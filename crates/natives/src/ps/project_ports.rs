//! Read-only project listener discovery. Parentage alone is not project
//! ownership.

use std::{
	collections::{HashMap, HashSet},
	fs, io,
	net::IpAddr,
	os::fd::AsRawFd,
	path::{Path, PathBuf},
	time::{SystemTime, UNIX_EPOCH},
};

use omp_builtins::proc_net::{InetSocket, parse_inet_line};
use omp_shell::sys::proc::{self, ProcInfo, ProcState};

use super::{ProjectTcpListener, ProjectTcpScan};
use crate::task::CancelToken;

fn note(limits: &mut Vec<String>, text: &str) {
	if !limits.iter().any(|item| item == text) {
		limits.push(text.to_owned());
	}
}

fn read_issue(error: &io::Error, limits: &mut Vec<String>) {
	if error.kind() != io::ErrorKind::NotFound {
		note(
			limits,
			"Some process details were unreadable; permissions or procfs restrictions can hide \
			 listeners.",
		);
	}
}

fn tables(limits: &mut Vec<String>) -> io::Result<HashMap<u64, InetSocket>> {
	let mut sockets = HashMap::new();
	let mut readable = false;
	for (name, v6) in [("tcp", false), ("tcp6", true)] {
		match fs::read_to_string(format!("/proc/self/net/{name}")) {
			Ok(text) => {
				readable = true;
				for line in text.lines().skip(1) {
					match parse_inet_line(line, v6) {
						Some(socket) if socket.state == 0x0a && socket.inode != 0 => {
							sockets.insert(socket.inode, socket);
						},
						Some(_) => {},
						None => note(limits, "Some socket table rows could not be decoded."),
					}
				}
			},
			Err(_) => note(limits, "An IPv4 or IPv6 TCP table was unavailable."),
		}
	}
	if readable {
		Ok(sockets)
	} else {
		Err(io::Error::other("TCP tables are unavailable in this network namespace"))
	}
}

fn exposure(address: IpAddr) -> &'static str {
	let address = match address {
		IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(address, IpAddr::V4),
		_ => address,
	};
	if address.is_unspecified() {
		"wildcard"
	} else if address.is_loopback() {
		"loopback"
	} else {
		"interface"
	}
}

fn same_process(before: &ProcInfo, after: &ProcInfo) -> bool {
	before.pid == after.pid && before.start == after.start && after.state != ProcState::Zombie
}

fn namespace(base: &Path, kind: &str) -> io::Result<PathBuf> {
	fs::read_link(base.join("ns").join(kind))
}

pub(super) fn scan(project_dir: &str, ct: &CancelToken) -> io::Result<ProjectTcpScan> {
	let project = fs::canonicalize(project_dir)?;
	if !project.is_dir() {
		return Err(io::Error::other("Project path is not a directory"));
	}
	let epoch_ms = super::start_to_epoch_ms()
		.ok_or_else(|| io::Error::other("The kernel boot time is unavailable"))?;
	let self_proc = Path::new("/proc/self");
	let net = namespace(self_proc, "net")?;
	let mount = namespace(self_proc, "mnt")?;
	let mut limits = Vec::new();
	let sockets = tables(&mut limits)?;
	let table = proc::list()?;
	let mut listeners = Vec::new();
	// Keep process identity and cwd checks together, and anchor all procfs reads
	// to an open directory. A reused numeric PID cannot redirect these reads.
	for process in table.iter().filter(|p| p.state != ProcState::Zombie) {
		ct.heartbeat()
			.map_err(|err| io::Error::other(err.to_string()))?;
		let directory = match fs::File::open(format!("/proc/{}", process.pid)) {
			Ok(directory) => directory,
			Err(error) => {
				read_issue(&error, &mut limits);
				continue;
			},
		};
		if !proc::info(process.pid).is_some_and(|after| same_process(process, &after)) {
			continue;
		}
		let base = PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()));
		let cwd = match fs::canonicalize(base.join("cwd")) {
			Ok(cwd) => cwd,
			Err(error) => {
				read_issue(&error, &mut limits);
				continue;
			},
		};
		if !cwd.starts_with(&project) {
			continue;
		}
		let same_namespaces = || -> io::Result<bool> {
			Ok(namespace(&base, "net")? == net && namespace(&base, "mnt")? == mount)
		};
		match same_namespaces() {
			Ok(true) => {},
			Ok(false) => {
				note(
					&mut limits,
					"Project processes in other network or mount namespaces were excluded.",
				);
				continue;
			},
			Err(error) => {
				read_issue(&error, &mut limits);
				continue;
			},
		}
		let descriptors = match fs::read_dir(base.join("fd")) {
			Ok(descriptors) => descriptors,
			Err(error) => {
				read_issue(&error, &mut limits);
				continue;
			},
		};
		let mut held = HashSet::new();
		for descriptor in descriptors {
			let target = descriptor.and_then(|entry| fs::read_link(entry.path()));
			match target {
				Ok(target) => {
					if let Some(inode) = target
						.to_str()
						.and_then(|text| text.strip_prefix("socket:["))
						.and_then(|text| text.strip_suffix(']'))
						.and_then(|text| text.parse::<u64>().ok())
						.filter(|inode| sockets.contains_key(inode))
					{
						held.insert(inode);
					}
				},
				Err(error) => read_issue(&error, &mut limits),
			}
		}
		if held.is_empty() {
			continue;
		}
		let command = super::scan::command_line(process);
		if !proc::info(process.pid).is_some_and(|after| same_process(process, &after))
			|| fs::canonicalize(base.join("cwd")).ok().as_ref() != Some(&cwd)
			|| !same_namespaces().unwrap_or(false)
		{
			note(
				&mut limits,
				"Process identity, cwd or namespace changed during the observation; affected rows \
				 were excluded.",
			);
			continue;
		}
		for inode in held {
			let socket = &sockets[&inode];
			listeners.push((inode, ProjectTcpListener {
				pid:         process.pid,
				started_at:  epoch_ms(process.start),
				command:     command.clone(),
				address:     socket.local.0.to_string(),
				port:        u32::from(socket.local.1),
				family:      if socket.local.0.is_ipv4() {
					"ipv4"
				} else {
					"ipv6"
				}
				.to_owned(),
				exposure:    exposure(socket.local.0).to_owned(),
				attribution: "cwd".to_owned(),
			}));
		}
	}
	// Reject sockets that disappeared or changed endpoints during the FD scan.
	let current = tables(&mut limits)?;
	listeners.retain(|(inode, _)| {
		let stable = sockets
			.get(inode)
			.zip(current.get(inode))
			.is_some_and(|(before, after)| {
				before.local == after.local && before.remote == after.remote
			});
		if !stable {
			note(
				&mut limits,
				"Listeners changed during the observation; affected rows were excluded.",
			);
		}
		stable
	});
	let mut listeners: Vec<_> = listeners
		.into_iter()
		.map(|(_, listener)| listener)
		.collect();
	listeners.sort_by(|a, b| {
		(a.port, &a.family, &a.address, a.pid).cmp(&(b.port, &b.family, &b.address, b.pid))
	});
	let status = if limits.is_empty() { "ok" } else { "partial" }.to_owned();
	limits.push(
		"Attribution uses canonical process cwd within this project, not ancestry; processes with \
		 other cwd values are excluded."
			.to_owned(),
	);
	limits.push(
		"This is a best-effort observation, not an atomic snapshot; processes and descriptor \
		 ownership can change while scanning."
			.to_owned(),
	);
	limits.push(
		"Scope is visible procfs processes in this network and mount namespace; permissions, \
		 containers and PID namespaces can hide listeners."
			.to_owned(),
	);
	limits.push(
		"Rows identify socket holders, not exclusive owners. Shared sockets can have multiple rows; \
		 binds do not prove external reachability or IPv6 dual-stack behavior."
			.to_owned(),
	);
	Ok(ProjectTcpScan {
		status,
		listeners,
		observed_at: SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.map_err(io::Error::other)?
			.as_secs_f64()
			* 1000.0,
		limitations: limits,
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn exposure_distinguishes_binds_including_mapped_loopback() {
		for address in ["127.0.0.2", "::1", "::ffff:127.0.0.1"] {
			assert_eq!(exposure(address.parse().unwrap()), "loopback");
		}
		for address in ["0.0.0.0", "::", "::ffff:0.0.0.0"] {
			assert_eq!(exposure(address.parse().unwrap()), "wildcard");
		}
		for address in ["192.0.2.1", "fe80::1", "::ffff:192.0.2.1"] {
			assert_eq!(exposure(address.parse().unwrap()), "interface");
		}
	}

	#[test]
	fn identity_rejects_reused_pids_and_zombies() {
		let before = proc::info(std::process::id() as i32).unwrap();
		let mut after = before.clone();
		assert!(same_process(&before, &after));
		after.start += 1;
		assert!(!same_process(&before, &after));
		after = before.clone();
		after.state = ProcState::Zombie;
		assert!(!same_process(&before, &after));
	}

	#[test]
	fn unreadable_processes_report_limits_but_normal_exit_is_not_a_permission_failure() {
		let mut limits = Vec::new();
		read_issue(&io::Error::from(io::ErrorKind::NotFound), &mut limits);
		assert!(limits.is_empty());
		read_issue(&io::Error::from(io::ErrorKind::PermissionDenied), &mut limits);
		assert!(!limits.is_empty());
	}
}

#[cfg(test)]
mod live_tests {
	use std::{
		net::TcpListener,
		os::{fd::AsRawFd, unix::process::CommandExt},
		process::{Child, Command, Stdio},
	};

	use super::*;

	struct Holder(Child);

	impl Drop for Holder {
		fn drop(&mut self) {
			let _ = self.0.kill();
			let _ = self.0.wait();
		}
	}

	#[test]
	#[ignore = "child fixture for project listener discovery"]
	fn holder() {
		if std::env::var_os("PROJECT_PORTS_TEST_HOLDER").is_some() {
			std::thread::sleep(std::time::Duration::from_secs(30));
		}
	}

	fn spawn_holder(cwd: &Path, descriptors: [i32; 2]) -> Holder {
		let mut command = Command::new(std::env::current_exe().unwrap());
		command
			.args(["ps::project_ports::live_tests::holder", "--exact", "--ignored"])
			.current_dir(cwd)
			.env_clear()
			.env("PROJECT_PORTS_TEST_HOLDER", "1")
			.stdin(Stdio::null())
			.stdout(Stdio::null())
			.stderr(Stdio::null());
		// SAFETY: fcntl is async-signal-safe and changes only inherited FD flags
		// in the child. Both descriptors belong to live listeners in the parent.
		unsafe {
			command.pre_exec(move || {
				for fd in descriptors {
					if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
						return Err(io::Error::last_os_error());
					}
				}
				Ok(())
			});
		}
		Holder(command.spawn().unwrap())
	}

	#[test]
	fn untagged_shared_holders_use_canonical_project_cwd_and_boundary() {
		let temporary = tempfile::tempdir().unwrap();
		let project = temporary.path().join("app");
		let nested = project.join("server");
		let sibling = temporary.path().join("application");
		let alias = temporary.path().join("alias");
		fs::create_dir_all(&nested).unwrap();
		fs::create_dir(&sibling).unwrap();
		std::os::unix::fs::symlink(&project, &alias).unwrap();
		let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
		let duplicate = listener.try_clone().unwrap();
		let port = u32::from(listener.local_addr().unwrap().port());
		let descriptors = [listener.as_raw_fd(), duplicate.as_raw_fd()];
		let first = spawn_holder(&nested, descriptors);
		let second = spawn_holder(&nested, descriptors);
		let foreign = spawn_holder(&sibling, descriptors);
		let result = scan(alias.to_str().unwrap(), &CancelToken::default()).unwrap();
		let rows: Vec<_> = result
			.listeners
			.iter()
			.filter(|row| row.port == port)
			.collect();
		for child in [&first, &second] {
			let matches: Vec<_> = rows
				.iter()
				.filter(|row| row.pid == child.0.id() as i32)
				.collect();
			assert_eq!(matches.len(), 1, "one row per process despite duplicated FDs");
			assert_eq!(matches[0].address, "127.0.0.1");
			assert_eq!(matches[0].exposure, "loopback");
			assert_eq!(matches[0].attribution, "cwd");
			assert!(matches[0].started_at > 0.0);
		}
		assert!(!rows.iter().any(|row| row.pid == foreign.0.id() as i32));
		assert!(!rows.iter().any(|row| row.pid == std::process::id() as i32));
	}
}
