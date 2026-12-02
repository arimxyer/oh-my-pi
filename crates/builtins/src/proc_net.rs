//! Shared Linux procfs Internet socket table decoder.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// One row of a `/proc/net/{tcp,tcp6,udp,udp6}` table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InetSocket {
	pub local: (IpAddr, u16),
	pub remote: (IpAddr, u16),
	pub state: u8,
	pub inode: u64,
	/// Receive and send queue lengths.
	pub queues: Option<(u64, u64)>,
}

/// Decode a data row, excluding the table header.
pub fn parse_inet_line(line: &str, v6: bool) -> Option<InetSocket> {
	let mut fields = line.split_whitespace();
	fields.next()?;
	let local = parse_address(fields.next()?, v6)?;
	let remote = parse_address(fields.next()?, v6)?;
	let state = u8::from_str_radix(fields.next()?, 16).ok()?;
	let queues = fields.next()?.split_once(':').and_then(|(send, receive)| {
		Some((u64::from_str_radix(receive, 16).ok()?, u64::from_str_radix(send, 16).ok()?))
	});
	let inode = fields.nth(4)?.parse().ok()?;
	Some(InetSocket { local, remote, state, inode, queues })
}

/// `ADDR:PORT` uses native-endian 32-bit words, including IPv6.
fn parse_address(text: &str, v6: bool) -> Option<(IpAddr, u16)> {
	let (address, port) = text.split_once(':')?;
	let port = u16::from_str_radix(port, 16).ok()?;
	let address = if v6 {
		if address.len() != 32 {
			return None;
		}
		let mut bytes = [0u8; 16];
		for (index, chunk) in bytes.chunks_exact_mut(4).enumerate() {
			let word = u32::from_str_radix(address.get(index * 8..index * 8 + 8)?, 16).ok()?;
			chunk.copy_from_slice(&word.to_ne_bytes());
		}
		IpAddr::V6(Ipv6Addr::from(bytes))
	} else {
		if address.len() != 8 {
			return None;
		}
		IpAddr::V4(Ipv4Addr::from(u32::from_str_radix(address, 16).ok()?.to_ne_bytes()))
	};
	Some((address, port))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn addresses_are_native_endian_words() {
		let local = u32::from_ne_bytes([127, 0, 0, 1]);
		assert_eq!(parse_address(&format!("{local:08X}:1F90"), false), Some((IpAddr::V4(Ipv4Addr::LOCALHOST), 8080)));
		let one = u32::from_ne_bytes([0, 0, 0, 1]);
		assert_eq!(parse_address(&format!("000000000000000000000000{one:08X}:0050"), true), Some((IpAddr::V6(Ipv6Addr::LOCALHOST), 80)));
		assert_eq!(parse_address("7F:0050", false), None);
		assert_eq!(parse_address("00000000:10000", false), None);
	}

	#[test]
	fn rows_preserve_state_inode_and_queues() {
		let row = "0: 00000000:1F90 00000000:0000 0A 00000002:00000003 00:00000000 00000000 1000 0 12345";
		let socket = parse_inet_line(row, false).unwrap();
		assert_eq!(socket.local, (IpAddr::V4(Ipv4Addr::UNSPECIFIED), 8080));
		assert_eq!((socket.state, socket.inode, socket.queues), (10, 12345, Some((3, 2))));
		assert_eq!(parse_inet_line("sl local_address rem_address st", false), None);
		assert_eq!(parse_inet_line(&row.replace("12345", "0"), false).unwrap().inode, 0);
		assert_eq!(parse_inet_line(&row.replace("0A", "01"), false).unwrap().state, 1);
	}
}
