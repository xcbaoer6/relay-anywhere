// Tests for the sibling module; split out to keep each file
// single-responsibility and under the size limit.

    use super::*;

    #[tokio::test]
    async fn control_jumps_ahead_of_frames() {
        let q = SendQueue::new();
        q.push_frame(vec![1], false);
        q.push_control(vec![2]);
        match q.next().await {
            Some(Outbound::Control(b)) => assert_eq!(b, vec![2]),
            other => panic!("expected control first, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn overflow_enters_awaiting_keyframe_and_drops_all_later_deltas() {
        let q = SendQueue::new();
        for i in 0..MAX_QUEUED_FRAMES {
            assert_eq!(q.push_frame(vec![i as u8], false), FrameOutcome::Queued);
        }
        // First unqueueable delta breaks the chain...
        assert_eq!(
            q.push_frame(vec![9], false),
            FrameOutcome::DroppedNeedsKeyframe
        );
        // ...and every later delta is dropped, never queued behind
        // the break, even as the send task drains the valid prefix.
        assert_eq!(
            q.push_frame(vec![10], false),
            FrameOutcome::DroppedNeedsKeyframe
        );
        assert!(matches!(q.next().await, Some(Outbound::Frame(_))));
        assert_eq!(
            q.push_frame(vec![11], false),
            FrameOutcome::DroppedNeedsKeyframe
        );
        assert_eq!(q.dropped_deltas(), 3);
        // The queued prefix still decodes in order.
        for i in 1..MAX_QUEUED_FRAMES {
            match q.next().await {
                Some(Outbound::Frame(b)) => assert_eq!(b, vec![i as u8]),
                other => panic!("expected queued delta {i}, got {other:?}"),
            }
        }
        // A keyframe re-anchors: deltas flow again.
        assert_eq!(q.push_frame(vec![20], true), FrameOutcome::Queued);
        assert_eq!(q.push_frame(vec![21], false), FrameOutcome::Queued);
    }

    #[tokio::test]
    async fn keyframe_covers_queued_deltas_without_requesting_another() {
        let q = SendQueue::new();
        q.push_frame(vec![1], false);
        q.push_frame(vec![2], false);
        // Covered drops are not chain breaks: no keyframe request.
        // (The old code reported a drop here, and the caller turned
        // it into an encoder restart — the self-exciting loop.)
        assert_eq!(q.push_frame(vec![3], true), FrameOutcome::Queued);
        assert_eq!(q.queued_frames(), 1);
        match q.next().await {
            Some(Outbound::Frame(bytes)) => assert_eq!(bytes, vec![3]),
            other => panic!("expected keyframe, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn keyframes_never_stack_and_queue_stays_bounded() {
        let q = SendQueue::new();
        // Slow viewer: keyframes keep arriving while nothing drains.
        for i in 0..50u8 {
            assert_eq!(q.push_frame(vec![i], true), FrameOutcome::Queued);
            assert_eq!(q.push_frame(vec![100 + i], false), FrameOutcome::Queued);
            assert!(q.queued_frames() <= MAX_QUEUED_FRAMES);
        }
        // Only the newest keyframe (and its delta) survive.
        match q.next().await {
            Some(Outbound::Frame(b)) => assert_eq!(b, vec![49]),
            other => panic!("expected newest keyframe, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn position_is_latest_wins_and_control_is_bounded() {
        let q = SendQueue::new();
        for i in 0..100u8 {
            q.push_position(vec![i]);
        }
        assert_eq!(q.queued_control(), 1);
        match q.next().await {
            Some(Outbound::Control(b)) => assert_eq!(b, vec![99]),
            other => panic!("expected latest position, got {other:?}"),
        }
        for i in 0..(MAX_QUEUED_CONTROL + 50) {
            q.push_control(vec![(i % 251) as u8]);
        }
        assert_eq!(q.queued_control(), MAX_QUEUED_CONTROL);
        // Oldest evicted, newest kept: first out is #50, last is last.
        match q.next().await {
            Some(Outbound::Control(b)) => assert_eq!(b, vec![50]),
            other => panic!("expected oldest surviving control, got {other:?}"),
        }
        let mut last = None;
        q.close();
        while let Some(Outbound::Control(b)) = q.next().await {
            last = Some(b);
        }
        assert_eq!(last, Some(vec![((MAX_QUEUED_CONTROL + 49) % 251) as u8]));
    }

    #[tokio::test]
    async fn next_control_waits_past_frames() {
        let q = SendQueue::new();
        q.push_frame(vec![1], true);
        q.push_position(vec![2]);
        // While a frame pacing-waits, control still gets out.
        match q.next_control().await {
            Some(Outbound::Control(b)) => assert_eq!(b, vec![2]),
            other => panic!("expected position, got {other:?}"),
        }
        q.close();
        assert!(q.next_control().await.is_none());
        // The frame is still there for next().
        assert!(matches!(q.next().await, Some(Outbound::Frame(_))));
    }

    #[test]
    fn pacer_bounds_sustained_rate() {
        let mut p = Pacer::new(100_000);
        let t0 = Instant::now();
        // Burst allowance (64 KB floor) covers the first chunk.
        assert_eq!(p.wait_for(64 * 1024, t0), Duration::ZERO);
        // Next 100 KB at 100 KB/s waits about a second.
        let wait = p.wait_for(100_000, t0);
        assert!(wait > Duration::from_millis(900) && wait < Duration::from_millis(1100));
        // After time passes, tokens refill.
        assert_eq!(p.wait_for(10_000, t0 + Duration::from_secs(3)), Duration::ZERO);
    }
