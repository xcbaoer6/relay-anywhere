// Tests for the sibling module; split out to keep each file
// single-responsibility and under the size limit.

    use super::*;

    fn feed(
        c: &mut AdaptController,
        conn: u64,
        start_ms: u64,
        count: u64,
        step_ms: u64,
        rtt_ms: u64,
    ) -> Option<Ladder> {
        let mut out = None;
        for i in 0..count {
            if let Some(l) = c.on_rtt(conn, start_ms + i * step_ms, Duration::from_millis(rtt_ms))
            {
                out = Some(l);
            }
        }
        out
    }

    #[test]
    fn spike_does_not_downgrade_but_queueing_does() {
        let mut c = AdaptController::new();
        c.register(1);
        // Baseline 20 ms for 2 s.
        feed(&mut c, 1, 0, 20, 100, 20);
        // Wi-Fi style spikes: most probes slow, the minimum stays.
        for i in 0..20 {
            let rtt = if i % 5 == 0 { 20 } else { 180 };
            c.on_rtt(1, 2000 + i * 100, Duration::from_millis(rtt));
        }
        assert_eq!(c.level(), 0, "spikes with a clean minimum must not downgrade");
        // True queueing: every probe slow, minimum rises 60 ms.
        let changed = feed(&mut c, 1, 5000, 15, 100, 80);
        assert!(changed.is_some());
        assert!(c.level() >= 1);
    }

    #[test]
    fn recovers_after_clean_window() {
        let mut c = AdaptController::new();
        c.register(1);
        feed(&mut c, 1, 0, 20, 100, 20);
        feed(&mut c, 1, 3000, 15, 100, 90);
        assert!(c.level() >= 1);
        let before = c.level();
        feed(&mut c, 1, 6000, 120, 100, 22);
        assert!(c.level() < before, "level {} should recover below {}", c.level(), before);
    }

    #[test]
    fn sustained_congestion_never_poisons_the_baseline() {
        let mut c = AdaptController::new();
        c.register(1);
        feed(&mut c, 1, 0, 20, 100, 20);
        // Congested for 90 s: far beyond any baseline window. The
        // ladder must stay down the whole time, never climb back
        // into the congestion because the baseline filled with
        // queued samples.
        feed(&mut c, 1, 3000, 900, 100, 90);
        assert!(c.level() >= 2, "level {} climbed during sustained congestion", c.level());
        // And recovery is still judged against the true baseline.
        let before = c.level();
        feed(&mut c, 1, 100_000, 200, 100, 21);
        assert!(c.level() < before);
    }

    #[test]
    fn congested_from_birth_steps_down_on_the_absolute_fallback() {
        let mut c = AdaptController::new();
        c.register(1);
        // No clean baseline ever: 450 ms from the first probe.
        // Relative queueing reads zero, so only the absolute
        // fallback can act — and it caps at ABSOLUTE_MAX_LEVEL.
        feed(&mut c, 1, 2000, 100, 100, 450);
        assert_eq!(c.level(), ABSOLUTE_MAX_LEVEL);
        // Once the link shows a sub-ceiling RTT, relative governs:
        // clean probes climb back after the clean window.
        feed(&mut c, 1, 20_000, 200, 100, 40);
        assert!(c.level() < ABSOLUTE_MAX_LEVEL);
    }

    #[test]
    fn worst_connection_decides_and_fast_one_cannot_mask_it() {
        let mut c = AdaptController::new();
        c.register(1);
        c.register(2);
        // Both clean, then conn 2 queues while conn 1 stays fast.
        for i in 0..20 {
            c.on_rtt(1, i * 100, Duration::from_millis(15));
            c.on_rtt(2, i * 100, Duration::from_millis(20));
        }
        for i in 0..30 {
            c.on_rtt(1, 3000 + i * 100, Duration::from_millis(15));
            c.on_rtt(2, 3000 + i * 100, Duration::from_millis(120));
        }
        assert!(c.level() >= 1, "slow connection was masked by the fast one");
        // Conn 1 alone clean for a long window must not upgrade
        // while conn 2 is still congested and fresh.
        let level = c.level();
        for i in 0..30 {
            c.on_rtt(1, 7000 + i * 100, Duration::from_millis(15));
            c.on_rtt(2, 7000 + i * 100, Duration::from_millis(120));
        }
        assert!(c.level() >= level);
    }

    #[test]
    fn decoder_pressure_is_per_connection() {
        let mut c = AdaptController::new();
        c.register(1);
        c.register(2);
        // Conn 1's decoder struggles; conn 2's healthy acks must
        // not clear conn 1's pressure timer.
        assert!(c.on_decode_wait(1, 2000, Duration::from_millis(90)).is_none());
        assert!(c.on_decode_wait(2, 2500, Duration::from_millis(5)).is_none());
        let changed = c.on_decode_wait(1, 3500, Duration::from_millis(90));
        assert!(changed.is_some());
        assert_eq!(c.level(), 1);
        // Conn 1's own healthy ack does clear its own pressure.
        assert!(c.on_decode_wait(1, 4000, Duration::from_millis(90)).is_none());
        assert!(c.on_decode_wait(1, 4500, Duration::from_millis(5)).is_none());
        assert!(c.on_decode_wait(1, 6000, Duration::from_millis(90)).is_none());
        assert_eq!(c.level(), 1);
    }

    #[test]
    fn last_viewer_leaving_resets_the_ladder() {
        let mut c = AdaptController::new();
        c.register(1);
        c.register(2);
        feed(&mut c, 1, 0, 20, 100, 20);
        feed(&mut c, 1, 3000, 30, 100, 120);
        assert!(c.level() >= 1);
        c.unregister(1, 10_000);
        assert!(c.level() >= 1, "one viewer remains: no reset yet");
        c.unregister(2, 10_100);
        assert_eq!(c.level(), 0, "no viewers: ladder must reset");
        // A fresh viewer starts from full quality and its own baseline.
        c.register(3);
        feed(&mut c, 3, 20_000, 30, 100, 25);
        assert_eq!(c.level(), 0);
    }

    #[test]
    fn base_bitrate_in_band() {
        assert_eq!(base_bitrate_bps(1280, 800, 30), 1_843_200);
        assert!(base_bitrate_bps(3840, 2160, 60) <= 8_000_000);
        assert!(base_bitrate_bps(320, 240, 30) >= 600_000);
    }
