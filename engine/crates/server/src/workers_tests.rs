// Tests for the sibling module; split out to keep each file
// single-responsibility and under the size limit.

    use super::*;

    #[test]
    fn pure_pointer_move_does_not_force_a_frame() {
        let mv = InputRecord::PointerMove { x: 1, y: 2, buttons: 0, modifiers: 0 };
        assert!(!forces_frame(&mv));
        // Keys, clicks, wheel and text (the Chinese-input path) do.
        assert!(forces_frame(&InputRecord::KeyDown { key: 1, buttons: 0, modifiers: 0 }));
        assert!(forces_frame(&InputRecord::ButtonDown {
            button: 1, x: 0, y: 0, buttons: 1, modifiers: 0,
        }));
        assert!(forces_frame(&InputRecord::Wheel {
            horizontal: false, delta: 1, x: 0, y: 0, buttons: 0, modifiers: 0,
        }));
        assert!(forces_frame(&InputRecord::Text { codepoint: 0x4e2d }));
    }

    #[test]
    fn codec_switch_announced_once_per_initiation() {
        let mut a = CodecSwitchAnnouncer::new(Codec::H264);
        assert!(!a.observe(Codec::H264));
        assert!(a.observe(Codec::Hevc));
        // Encode worker still catching up: no repeat announcements.
        assert!(!a.observe(Codec::Hevc));
        assert!(!a.observe(Codec::Hevc));
        // Switching back is a new initiation.
        assert!(a.observe(Codec::H264));
        assert!(!a.observe(Codec::H264));
    }
