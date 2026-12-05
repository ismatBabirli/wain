//! The health port, plain HTTP: `/healthz` and `/status` for the container's
//! own health check. Nothing outside reaches it: the proxy passes 443 alone.

use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};

use crate::visitor::{health, read_head};
use crate::Relay;

/// The health port for the life of the process.
pub async fn listen(relay: Arc<Relay>, listener: TcpListener) {
    loop {
        let Ok((stream, _)) = listener.accept().await else { continue };
        let relay = relay.clone();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(Duration::from_secs(10), answer(stream, &relay)).await;
        });
    }
}

async fn answer(mut stream: TcpStream, relay: &Relay) -> Option<()> {
    let head = read_head(&mut stream).await?;
    let text = String::from_utf8_lossy(&head);
    let line = text.lines().next().unwrap_or_default();
    let reply = health(relay, line).unwrap_or_else(|| {
        "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_string()
    });
    stream.write_all(reply.as_bytes()).await.ok()?;
    let _ = stream.shutdown().await;
    Some(())
}
