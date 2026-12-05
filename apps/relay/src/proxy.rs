//! The PROXY protocol v2 header Traefik puts in front of every connection it
//! passes through to the relay, so limits and logs see the visitor's address
//! rather than the proxy's. Required on every connection where it is turned on
//! (`RELAY_PROXY_PROTOCOL=1`): the port is reached through the proxy alone, and
//! a header that could be skipped is one a visitor could forge.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use tokio::io::{AsyncRead, AsyncReadExt};

const SIGNATURE: &[u8; 12] = b"\r\n\r\n\0\r\nQUIT\n";

/// Reads the header off `stream`. Answers the client's address, or `None`
/// for a `LOCAL` connection (the proxy's own) or an address family it does
/// not carry, where the socket's peer stands.
pub async fn read<S: AsyncRead + Unpin>(stream: &mut S) -> Result<Option<SocketAddr>, String> {
    let mut head = [0u8; 16];
    stream.read_exact(&mut head).await.map_err(|e| format!("read: {e}"))?;
    if &head[..12] != SIGNATURE || head[12] >> 4 != 2 {
        return Err("no PROXY v2 header".into());
    }
    let len = u16::from_be_bytes([head[14], head[15]]) as usize;
    // Addresses and a few TLVs: anything near a full record is not a proxy's.
    if len > 1024 {
        return Err("PROXY header too long".into());
    }
    let mut body = vec![0u8; len];
    stream.read_exact(&mut body).await.map_err(|e| format!("read: {e}"))?;
    if head[12] & 0x0f == 0 {
        return Ok(None);
    }
    let port = |at: usize| u16::from_be_bytes([body[at], body[at + 1]]);
    Ok(match head[13] >> 4 {
        1 if len >= 12 => {
            let ip = Ipv4Addr::new(body[0], body[1], body[2], body[3]);
            Some(SocketAddr::new(IpAddr::V4(ip), port(8)))
        }
        2 if len >= 36 => {
            let ip: [u8; 16] = body[..16].try_into().expect("16 bytes");
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(ip)), port(32)))
        }
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(cmd: u8, fam: u8, addrs: &[u8]) -> Vec<u8> {
        let mut h = SIGNATURE.to_vec();
        h.extend_from_slice(&[0x20 | cmd, fam]);
        h.extend_from_slice(&(addrs.len() as u16).to_be_bytes());
        h.extend_from_slice(addrs);
        h
    }

    #[tokio::test]
    async fn reads_the_visitor_and_leaves_the_rest() {
        let mut v4 = header(1, 0x11, &[203, 0, 113, 7, 10, 0, 0, 2, 0x30, 0x39, 0x01, 0xbb]);
        v4.extend_from_slice(b"\x16rest");
        let mut stream = &v4[..];
        assert_eq!(read(&mut stream).await.unwrap(), Some("203.0.113.7:12345".parse().unwrap()));
        assert_eq!(stream, b"\x16rest", "the TLS record is untouched");

        let mut addrs = vec![0x20, 0x01, 0x0d, 0xb8].into_iter().chain([0; 12]).collect::<Vec<_>>();
        addrs.extend([0; 16]);
        addrs.extend([0x01, 0xbb, 0x01, 0xbb]);
        let v6 = header(1, 0x21, &addrs);
        assert_eq!(read(&mut &v6[..]).await.unwrap(), Some("[2001:db8::]:443".parse().unwrap()));
    }

    #[tokio::test]
    async fn the_proxys_own_connection_names_nobody() {
        assert_eq!(read(&mut &header(0, 0x00, &[])[..]).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_connection_without_a_header_is_refused() {
        let hello = [0x16, 3, 1, 0, 5, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0];
        assert!(read(&mut &hello[..]).await.is_err());
    }
}
