pub(crate) fn is_game_frame(width: u32, height: u32) -> bool {
    let (w, h) = (u64::from(width), u64::from(height));
    w >= 960 && h >= 600 && (6 * h..=18 * h).contains(&(5 * w))
}

pub(crate) fn uid_bounds(width: u32, height: u32, reference: [u32; 2], roi: [u32; 4]) -> [u32; 4] {
    let [rw, rh] = reference;
    let [x, y, w, h] = roi;
    // Use the smaller scale as an exact fraction. Both implementations round halves up.
    let (numerator, denominator) =
        if u64::from(width) * u64::from(rh) <= u64::from(height) * u64::from(rw) {
            (u64::from(width), u64::from(rw))
        } else {
            (u64::from(height), u64::from(rh))
        };
    let scaled =
        |value: u32| ((u64::from(value) * numerator + denominator / 2) / denominator) as u32;
    let right = width.saturating_sub(scaled(rw - (x + w)));
    let bottom = height.saturating_sub(scaled(rh - (y + h)));
    let left = right.saturating_sub(scaled(w));
    let top = bottom.saturating_sub(scaled(h));
    [left, top, right, bottom]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_full_frames_and_inclusive_aspect_thresholds() {
        for (width, height) in [
            (1280, 720),
            (1280, 800),
            (1920, 1200),
            (2560, 1080),
            (960, 800),
            (2160, 600),
        ] {
            assert!(is_game_frame(width, height), "{width}x{height}");
        }
    }

    #[test]
    fn rejects_crops_and_frames_outside_aspect_bounds() {
        for (width, height) in [
            (160, 80),
            (959, 600),
            (960, 599),
            (960, 801),
            (2161, 600),
            (1280, 5120),
        ] {
            assert!(!is_game_frame(width, height), "{width}x{height}");
        }
    }

    #[test]
    fn anchors_the_mask_on_both_axes() {
        for (width, height, expected) in [
            (1280, 720, [1140, 700, 1280, 720]),
            (1280, 800, [1140, 780, 1280, 800]),
            (1920, 1200, [1710, 1170, 1920, 1200]),
            (2560, 1080, [2350, 1050, 2560, 1080]),
            (1280, 5120, [1140, 5100, 1280, 5120]),
        ] {
            assert_eq!(
                uid_bounds(width, height, [1280, 720], [1140, 700, 140, 20]),
                expected
            );
        }
    }

    #[test]
    fn scales_nonzero_margins_and_rounds_halves_up() {
        assert_eq!(
            uid_bounds(2560, 1080, [1280, 720], [1139, 699, 139, 19]),
            [2348, 1048, 2557, 1077],
        );
    }
}
