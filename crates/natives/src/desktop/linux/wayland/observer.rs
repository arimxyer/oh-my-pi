//! Cached listings are hints only. A monitor crop requires fresh, matching
//! geometry from KWin itself on both sides of the portal acquisition.

use std::time::Duration;

use futures::StreamExt as _;
use serde::Deserialize;
use zbus::{MessageStream, message::Type};

use super::{AtSpiWindow, unique_pid};
use crate::desktop::types::{DesktopWorkspace, DesktopWorkspaceSnapshot, DesktopWorkspaceWindow};

const PATH: &str = "/Observer";
const INTERFACE: &str = "sh.omp.WindowObserver1";

#[derive(Deserialize)]
pub(super) struct Snapshot {
	desktop:  String,
	active:   Option<String>,
	activity: String,
	outputs:  Vec<Output>,
	windows:  Vec<Window>,
}

#[derive(Debug, Deserialize, PartialEq)]
struct Window {
	id:        String,
	app:       String,
	pid:       i64,
	client:    Rect,
	frame:     Rect,
	revision:  u64,
	closing:   bool,
	minimized: bool,
	hidden:    bool,
	excluded:  bool,
	desktops:  Vec<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
pub(super) struct Rect {
	pub x:      f64,
	pub y:      f64,
	pub width:  f64,
	pub height: f64,
}

impl Rect {
	fn intersects(self, other: Self) -> bool {
		self.x < other.x + other.width
			&& other.x < self.x + self.width
			&& self.y < other.y + other.height
			&& other.y < self.y + self.height
	}

	pub(super) fn origin(self) -> Option<(i32, i32)> {
		let coordinate = |value: f64| {
			(value.round() >= f64::from(i32::MIN) && value.round() <= f64::from(i32::MAX))
				.then_some(value.round() as i32)
		};
		Some((coordinate(self.x)?, coordinate(self.y)?))
	}
}

#[derive(Debug, Deserialize, PartialEq)]
pub(super) struct Output {
	name:   String,
	#[serde(flatten)]
	bounds: Rect,
}

impl Output {
	pub(super) fn matches(&self, position: Option<(i32, i32)>, size: Option<(i32, i32)>) -> bool {
		let (Some((x, y)), Some((width, height))) = (position, size) else {
			return false;
		};
		!self.name.is_empty()
			&& width > 0
			&& height > 0
			&& self.bounds
				== Rect {
					x:      f64::from(x),
					y:      f64::from(y),
					width:  f64::from(width),
					height: f64::from(height),
				}
	}
}

pub(super) fn outputs() -> Option<Vec<Output>> {
	Some(read_layout(true)?.outputs)
}

#[derive(Debug, PartialEq)]
pub(super) struct Placement {
	window:   Window,
	desktop:  String,
	activity: String,
	outputs:  Vec<Output>,
}

impl Placement {
	pub(super) fn client(&self) -> Rect {
		self.window.client
	}

	pub(super) fn has_monitor(&self, monitor: Rect) -> bool {
		self.outputs.iter().any(|output| output.bounds == monitor)
	}
}

impl Snapshot {
	fn visible(&self, window: &Window) -> bool {
		!window.minimized
			&& !window.hidden
			&& (window.desktops.is_empty() || window.desktops.contains(&self.desktop))
	}

	/// Count hidden twins too. AT-SPI reports integral logical sizes even on
	/// fractionally scaled outputs, so compare in that same coordinate space.
	fn matching_index(&self, pid: u32, width: u32, height: u32) -> Option<usize> {
		if pid == 0 || width == 0 || height == 0 || self.desktop.is_empty() {
			return None;
		}
		let mut matches = self.windows.iter().enumerate().filter(|(_, window)| {
			!window.closing
				&& window.pid == i64::from(pid)
				&& window.client.width.round() == f64::from(width)
				&& window.client.height.round() == f64::from(height)
		});
		let (index, _) = matches.next()?;
		matches.next().is_none().then_some(index)
	}

	fn unique(&self, pid: u32, width: u32, height: u32) -> Option<usize> {
		let index = self.matching_index(pid, width, height)?;
		self.visible(&self.windows[index]).then_some(index)
	}

	pub(super) fn inventory(
		self,
		workspaces: Vec<DesktopWorkspace>,
		mut accessible: Vec<AtSpiWindow>,
	) -> Option<DesktopWorkspaceSnapshot> {
		// KWin can remove a dynamic desktop between the two D-Bus reads.
		let known = |id: &String| workspaces.iter().any(|space| space.id == *id);
		if !known(&self.desktop) {
			return None;
		}
		let mut handles = vec![None; self.windows.len()];
		for i in 0..accessible.len() {
			let window = &accessible[i].window;
			if let Some(pid) = unique_pid(&accessible, window)
				&& let Some(index) = self.matching_index(pid, window.width, window.height)
			{
				handles[index] = Some(std::mem::take(&mut accessible[i].window.id));
			}
		}
		let mut windows = Vec::with_capacity(self.windows.len());
		for (window, window_id) in self.windows.into_iter().zip(handles) {
			if window.closing {
				continue;
			}
			if !window.desktops.iter().all(known) {
				return None;
			}
			windows.push(DesktopWorkspaceWindow {
				active: self.active.as_ref() == Some(&window.id),
				surface_id: window.id,
				app: window.app,
				pid: u32::try_from(window.pid).ok().filter(|pid| *pid != 0),
				window_id,
				on_all_workspaces: window.desktops.is_empty(),
				workspace_ids: window.desktops,
				minimized: window.minimized,
			});
		}
		Some(DesktopWorkspaceSnapshot { current_id: self.desktop, workspaces, windows })
	}

	pub(super) fn position(&self, pid: u32, width: u32, height: u32) -> Option<(i32, i32)> {
		self.windows[self.unique(pid, width, height)?]
			.client
			.origin()
	}

	fn placement(mut self, pid: u32, width: u32, height: u32) -> Option<Placement> {
		let index = self.unique(pid, width, height)?;
		let target = &self.windows[index];
		if target.id.is_empty()
			|| target.excluded
			|| self.windows[index + 1..].iter().any(|above| {
				(above.closing || self.visible(above)) && above.frame.intersects(target.client)
			}) {
			return None;
		}
		Some(Placement {
			window:   self.windows.swap_remove(index),
			desktop:  self.desktop,
			activity: self.activity,
			outputs:  self.outputs,
		})
	}
}

pub(super) fn capture(pid: u32, width: u32, height: u32) -> Option<Placement> {
	read_layout(true)?.placement(pid, width, height)
}

pub(super) fn read() -> Option<Snapshot> {
	read_layout(false)
}

pub(super) fn workspaces() -> Option<(Snapshot, Vec<DesktopWorkspace>)> {
	with_observer(async |connection, proxy, bus| {
		let kwin = bus
			.get_name_owner("org.kde.KWin".try_into().ok()?)
			.await
			.ok()?;
		let snapshot = fresh_layout(connection, proxy, kwin.as_str()).await?;
		let manager = zbus::Proxy::new(
			connection,
			kwin,
			"/VirtualDesktopManager",
			"org.kde.KWin.VirtualDesktopManager",
		)
		.await
		.ok()?;
		// KWin 6.8 advertises a(iss) in introspection but sends a(uss).
		let desktops: Vec<(u32, String, String)> = manager.get_property("desktops").await.ok()?;
		let mut workspaces = Vec::with_capacity(desktops.len());
		for (position, id, name) in desktops {
			workspaces.push(DesktopWorkspace { id, name, number: position.checked_add(1)? });
		}
		Some((snapshot, workspaces))
	})
}

fn read_layout(fresh: bool) -> Option<Snapshot> {
	with_observer(async |connection, proxy, bus| {
		if !fresh {
			let json: String = proxy.call("Snapshot", &()).await.ok()?;
			return serde_json::from_str(&json).ok();
		}
		let kwin = bus
			.get_name_owner("org.kde.KWin".try_into().ok()?)
			.await
			.ok()?;
		fresh_layout(connection, proxy, kwin.as_str()).await
	})
}

/// Resolve existing owners without activation. Each fresh request gets a new
/// unique bus address, so a delayed response cannot satisfy a later request.
fn with_observer<T>(
	query: impl AsyncFnOnce(&zbus::Connection, &zbus::Proxy<'_>, &zbus::fdo::DBusProxy<'_>) -> Option<T>,
) -> Option<T> {
	crate::dbus_rt::runtime().ok()?.block_on(async {
		tokio::time::timeout(Duration::from_millis(150), async {
			let connection = zbus::Connection::session().await.ok()?;
			let bus = zbus::fdo::DBusProxy::new(&connection).await.ok()?;
			let owner = bus
				.get_name_owner("sh.omp.WindowObserver".try_into().ok()?)
				.await
				.ok()?;
			let proxy = zbus::Proxy::new(&connection, owner, PATH, INTERFACE)
				.await
				.ok()?;
			query(&connection, &proxy, &bus).await
		})
		.await
		.ok()
		.flatten()
	})
}

async fn fresh_layout(
	connection: &zbus::Connection,
	proxy: &zbus::Proxy<'_>,
	kwin: &str,
) -> Option<Snapshot> {
	let mut stream = MessageStream::from(connection);
	let () = proxy.call("RequestLayout", &()).await.ok()?;
	while let Some(Ok(message)) = stream.next().await {
		let header = message.header();
		if header.message_type() != Type::MethodCall
			|| header.sender().map(|s| s.as_str()) != Some(kwin)
			|| header.path().map(|s| s.as_str()) != Some(PATH)
			|| header.interface().map(|s| s.as_str()) != Some(INTERFACE)
			|| header.member().map(|s| s.as_str()) != Some("Layout")
		{
			continue;
		}
		connection.reply(&header, &()).await.ok()?;
		let body = message.body();
		return serde_json::from_str(body.deserialize::<&str>().ok()?).ok();
	}
	None
}

#[cfg(test)]
mod tests {
	use super::*;

	fn window(id: &str, x: f64) -> Window {
		let rect = Rect { x, y: 80.0, width: 640.0, height: 480.0 };
		Window {
			id:        id.into(),
			app:       "editor".into(),
			pid:       42,
			client:    rect,
			frame:     rect,
			revision:  1,
			closing:   false,
			minimized: false,
			hidden:    false,
			excluded:  false,
			desktops:  vec!["current".into()],
		}
	}

	fn layout(windows: Vec<Window>) -> Snapshot {
		Snapshot {
			desktop: "current".into(),
			active: Some("target".into()),
			activity: String::new(),
			outputs: vec![],
			windows,
		}
	}

	fn spaces() -> Vec<DesktopWorkspace> {
		["current", "other", "empty"]
			.into_iter()
			.enumerate()
			.map(|(i, id)| DesktopWorkspace {
				id:     id.into(),
				name:   id.into(),
				number: i as u32 + 1,
			})
			.collect()
	}

	#[test]
	fn inventory_keeps_empty_desktops_and_never_conflates_pinned_or_closing_windows() {
		let snapshot = layout(vec![
			window("target", 0.0),
			Window { desktops: vec![], ..window("sticky", 0.0) },
			Window { minimized: true, desktops: vec!["other".into()], ..window("away", 0.0) },
			Window { closing: true, ..window("closed", 0.0) },
		])
		.inventory(spaces(), vec![])
		.unwrap();
		assert_eq!(snapshot.workspaces[2].id, "empty");
		assert_eq!(snapshot.windows.len(), 3);
		assert!(snapshot.windows[0].active);
		assert!(snapshot.windows[1].on_all_workspaces);
		assert_eq!(snapshot.windows[2].workspace_ids, ["other"]);
		assert!(snapshot.windows[2].minimized);
		assert!(
			snapshot
				.windows
				.iter()
				.all(|window| window.window_id.is_none())
		);
		let stale = layout(vec![Window { desktops: vec!["removed".into()], ..window("away", 0.0) }]);
		assert!(stale.inventory(spaces(), vec![]).is_none());
	}

	#[test]
	fn off_desktop_handle_requires_unique_matches_on_both_sides() {
		let away = || Window { desktops: vec!["other".into()], ..window("away", 10.0) };
		let ax = || {
			let mut entry = super::super::tests::portal_window(0, 0, 640, 480, false);
			entry.window.pid = Some(42);
			entry
		};
		let inventory =
			|windows, accessible| layout(windows).inventory(spaces(), accessible).unwrap();
		let listed = inventory(vec![away()], vec![ax()]);
		assert_eq!(listed.windows[0].window_id.as_deref(), Some("w"));
		assert!(
			inventory(vec![away()], vec![ax(), ax()]).windows[0]
				.window_id
				.is_none()
		);
		let twins = inventory(vec![away(), window("target", 0.0)], vec![ax()]);
		assert!(twins.windows.iter().all(|w| w.window_id.is_none()));
	}

	#[test]
	fn ambiguous_geometry_never_selects_a_window() {
		let mut hidden_duplicate = window("other", 500.0);
		hidden_duplicate.desktops = vec!["other".into()];
		let snapshot = layout(vec![window("target", 120.0), hidden_duplicate]);
		assert_eq!(snapshot.position(42, 640, 480), None);
		assert!(snapshot.placement(42, 640, 480).is_none());
	}

	#[test]
	fn only_overlapping_visible_windows_above_the_target_prevent_a_crop() {
		let overlay = |x| Window { pid: 43, ..window("other", x) };
		let target = || window("target", -444.0);
		let select = |windows| layout(windows).placement(42, 640, 480);
		assert!(select(vec![target(), overlay(195.0)]).is_none());
		assert!(select(vec![overlay(195.0), target()]).is_some());
		assert!(select(vec![target(), overlay(196.0)]).is_some());
		assert!(select(vec![target(), Window { minimized: true, ..overlay(0.0) }]).is_some());
		assert!(select(vec![Window { excluded: true, ..target() }]).is_none());
		let closing = || Window { closing: true, hidden: true, ..window("closing", 0.0) };
		assert!(select(vec![target(), closing()]).is_none());
		assert!(select(vec![closing(), target()]).is_some());
		assert!(select(vec![closing()]).is_none());
	}
}
