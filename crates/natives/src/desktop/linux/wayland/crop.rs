use super::observer::Rect;

#[derive(Debug, PartialEq)]
pub(super) struct Crop {
	pub logical: (i32, i32, u32, u32),
	pub pixels:  (u32, u32, u32, u32),
}

/// Keep KWin's fractional edges until after conversion to buffer pixels. The
/// frame API reports integral logical extents, relative to the full AX window.
pub(super) fn clip(monitor: Rect, client: Rect, width: u32, height: u32) -> Option<Crop> {
	let left = client.x.max(monitor.x);
	let top = client.y.max(monitor.y);
	let right = (client.x + client.width).min(monitor.x + monitor.width);
	let bottom = (client.y + client.height).min(monitor.y + monitor.height);
	if left >= right || top >= bottom {
		return None;
	}
	let x = |edge: f64| ((edge - monitor.x) * f64::from(width) / monitor.width).round() as u32;
	let y = |edge: f64| ((edge - monitor.y) * f64::from(height) / monitor.height).round() as u32;
	let (x0, y0, x1, y1) = (x(left), y(top), x(right), y(bottom));
	let w = (right - left).round() as u32;
	let h = (bottom - top).round() as u32;
	if x0 >= x1 || y0 >= y1 || w == 0 || h == 0 {
		return None;
	}
	Some(Crop {
		logical: (left.round() as i32, top.round() as i32, w, h),
		pixels:  (x0, y0, x1 - x0, y1 - y0),
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn clipped_karousel_client_uses_fractional_edges_before_pixel_rounding() {
		let monitor = Rect { x: 0.0, y: 0.0, width: 1280.0, height: 900.0 };
		let client = Rect { x: -444.4, y: 52.4, width: 850.0, height: 832.0 };
		let crop = clip(monitor, client, 1920, 1350).unwrap();
		assert_eq!(crop.pixels, (0, 79, 608, 1248));
		assert_eq!(crop.logical, (0, 52, 406, 832));
		assert!(clip(monitor, Rect { x: -850.0, ..client }, 1920, 1350).is_none());
	}
}
