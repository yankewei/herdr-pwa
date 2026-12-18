//! Minimal herdr-core client: plain JSON-RPC calls, event subscriptions and
//! framed attach streams.

use crate::config::Config;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, ReadHalf, WriteHalf};

/// One frame of the core's framed protocol: `[channel u32 LE][kind u8][len u32 LE][payload]`.
pub const HEADER: usize = 9;
pub const MAX_PAYLOAD: usize = 16 << 20;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const PUT_RPC_TIMEOUT: Duration = Duration::from_secs(90);

pub const DATA: u8 = 0;
pub const CREDIT: u8 = 1;
pub const CLOSE: u8 = 2;
pub const RESIZE: u8 = 3;
pub const FOCUS: u8 = 4;
pub const FACTS: u8 = 5;
pub const AUTOMATIC_INPUT: u8 = 6;

#[cfg(not(windows))]
pub type CoreStream = tokio::net::UnixStream;
#[cfg(windows)]
pub type CoreStream = tokio::net::windows::named_pipe::NamedPipeClient;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiError {
    pub kind: String,
    pub message: String,
    #[serde(default)]
    pub hint: String,
}

impl ApiError {
    pub fn new(kind: impl Into<String>, message: impl Into<String>, hint: impl Into<String>) -> Self {
        ApiError { kind: kind.into(), message: message.into(), hint: hint.into() }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("internal", message, "")
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new("unavailable", message, "check that herdr-core is running for this session")
    }

    pub fn from_rpc(value: &Value) -> Self {
        Self {
            kind: value["data"]["kind"].as_str().unwrap_or("internal").into(),
            message: value["message"].as_str().unwrap_or("core request failed").into(),
            hint: value["data"]["hint"].as_str().unwrap_or("").into(),
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl std::error::Error for ApiError {}

fn io_err(err: std::io::Error) -> ApiError {
    ApiError::unavailable(format!("cannot reach herdr-core: {err}"))
}

pub async fn connect(config: &Config) -> Result<CoreStream, ApiError> {
    let socket = config.core_socket().map_err(|e| ApiError::unavailable(e.to_string()))?;
    #[cfg(not(windows))]
    {
        tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::UnixStream::connect(&socket))
            .await
            .map_err(|_| ApiError::unavailable(format!("timed out connecting to herdr-core at {}", socket.display())))?
            .map_err(|err| {
                ApiError::unavailable(format!("cannot connect to herdr-core socket {}: {err}", socket.display()))
            })
    }
    #[cfg(windows)]
    {
        tokio::net::windows::named_pipe::ClientOptions::new().open(&socket).map_err(|err| {
            ApiError::unavailable(format!("cannot connect to herdr-core pipe {}: {err}", socket.display()))
        })
    }
}

/// One JSON-RPC call on its own plain-mode connection, like one `hc` command.
pub async fn call(config: &Config, method: &str, params: Value) -> Result<Value, ApiError> {
    let mut stream = connect(config).await?;
    let request = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    let line = format!("{request}\n");
    let timeout = if method == "terminal.put" { PUT_RPC_TIMEOUT } else { RPC_TIMEOUT };
    tokio::time::timeout(timeout, async {
        stream.write_all(line.as_bytes()).await.map_err(io_err)?;
        let mut reader = BufReader::new(stream);
        let mut reply = String::new();
        let n = reader.read_line(&mut reply).await.map_err(io_err)?;
        if n == 0 {
            return Err(ApiError::unavailable("herdr-core closed the connection before replying"));
        }
        let value: Value = serde_json::from_str(&reply)
            .map_err(|e| ApiError::internal(format!("invalid reply from herdr-core: {e}")))?;
        if let Some(error) = value.get("error") {
            return Err(ApiError::from_rpc(error));
        }
        Ok(value.get("result").cloned().unwrap_or(Value::Null))
    })
    .await
    .map_err(|_| ApiError::unavailable(format!("herdr-core timed out handling {method}")))?
}

/// Start a plain-mode event subscription and return its initial reply plus the
/// stream of notification lines.
pub async fn subscribe_events(config: &Config, params: Value) -> Result<(Value, BufReader<CoreStream>), ApiError> {
    let mut stream = connect(config).await?;
    let request = json!({"jsonrpc": "2.0", "id": 1, "method": "events.subscribe", "params": params});
    tokio::time::timeout(RPC_TIMEOUT, async {
        stream.write_all(format!("{request}\n").as_bytes()).await.map_err(io_err)?;
        let mut reader = BufReader::new(stream);
        let mut reply = String::new();
        let n = reader.read_line(&mut reply).await.map_err(io_err)?;
        if n == 0 {
            return Err(ApiError::unavailable("herdr-core closed the connection before subscribing"));
        }
        let value: Value = serde_json::from_str(&reply)
            .map_err(|e| ApiError::internal(format!("invalid reply from herdr-core: {e}")))?;
        if let Some(error) = value.get("error") {
            return Err(ApiError::from_rpc(error));
        }
        Ok((value.get("result").cloned().unwrap_or(Value::Null), reader))
    })
    .await
    .map_err(|_| ApiError::unavailable("herdr-core timed out while subscribing to events"))?
}

pub fn encode(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.extend_from_slice(&channel.to_le_bytes());
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

#[derive(Debug, Clone)]
pub struct Frame {
    pub channel: u32,
    pub kind: u8,
    pub payload: Vec<u8>,
}

pub async fn read_frame(stream: &mut (impl tokio::io::AsyncRead + Unpin)) -> std::io::Result<Option<Frame>> {
    let mut header = [0u8; HEADER];
    match stream.read_exact(&mut header).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err),
    }
    let channel = u32::from_le_bytes(header[0..4].try_into().unwrap());
    let kind = header[4];
    let len = u32::from_le_bytes(header[5..9].try_into().unwrap()) as usize;
    if len > MAX_PAYLOAD {
        return Err(std::io::Error::other(format!("frame of {len} bytes exceeds {MAX_PAYLOAD}")));
    }
    let mut payload = vec![0; len];
    stream.read_exact(&mut payload).await?;
    Ok(Some(Frame { channel, kind, payload }))
}

pub struct AttachCore {
    pub rx: BufReader<ReadHalf<CoreStream>>,
    pub tx: WriteHalf<CoreStream>,
    pub channel: u32,
    pub early: Vec<Frame>,
    pub result: Value,
}

/// Connect in framed mode and open a `terminal.attach` stream.
pub async fn open_attach(config: &Config, params: Value) -> Result<AttachCore, ApiError> {
    let stream = connect(config).await?;
    let (read_half, mut tx) = tokio::io::split(stream);
    let mut rx = BufReader::new(read_half);

    tokio::time::timeout(RPC_TIMEOUT, async {
        let hello = json!({"jsonrpc": "2.0", "id": 0, "method": "hello", "params": {"framed": true}});
        tx.write_all(format!("{hello}\n").as_bytes()).await.map_err(io_err)?;
        let mut hello_line = String::new();
        let n = rx.read_line(&mut hello_line).await.map_err(io_err)?;
        if n == 0 {
            return Err(ApiError::unavailable("herdr-core closed the connection during hello"));
        }
        let hello_reply: Value =
            serde_json::from_str(&hello_line).map_err(|e| ApiError::internal(format!("invalid hello reply: {e}")))?;
        if let Some(error) = hello_reply.get("error") {
            return Err(ApiError::from_rpc(error));
        }
        if hello_reply["result"]["framed"] != Value::Bool(true) {
            return Err(ApiError::new("unsupported", "herdr-core did not switch to framed mode", "update herdr-core"));
        }

        let request = json!({"jsonrpc": "2.0", "id": 1, "method": "terminal.attach", "params": params});
        tx.write_all(&encode(0, DATA, request.to_string().as_bytes())).await.map_err(io_err)?;

        let mut early = Vec::new();
        loop {
            let frame = read_frame(&mut rx)
                .await
                .map_err(io_err)?
                .ok_or_else(|| ApiError::unavailable("herdr-core closed the attach connection"))?;
            if frame.channel == 0 && frame.kind == DATA {
                let reply: Value = serde_json::from_slice(&frame.payload)
                    .map_err(|e| ApiError::internal(format!("invalid attach reply: {e}")))?;
                if let Some(error) = reply.get("error") {
                    return Err(ApiError::from_rpc(error));
                }
                let result = reply["result"].clone();
                let channel =
                    result["channel"].as_u64().ok_or_else(|| ApiError::internal("attach reply has no channel"))? as u32;
                return Ok(AttachCore { rx, tx, channel, early, result });
            }
            if frame.channel == 0 && frame.kind == CLOSE {
                return Err(ApiError::unavailable("herdr-core closed the attach channel"));
            }
            early.push(frame);
        }
    })
    .await
    .map_err(|_| ApiError::unavailable("herdr-core timed out while attaching to terminal"))?
}

/// Methods the PWA may invoke through `POST /api/rpc`.
pub fn allowed_method(method: &str) -> bool {
    matches!(
        method,
        "terminal.list"
            | "terminal.get"
            | "terminal.read"
            | "terminal.send"
            | "terminal.keys"
            | "terminal.interrupt"
            | "terminal.kill"
            | "terminal.rm"
            | "terminal.keep"
            | "terminal.label"
            | "terminal.put"
            | "terminal.run"
            | "templates.list"
            | "machine.list"
            | "server.status"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[tokio::test]
    async fn encode_and_read_frame_roundtrip() {
        let bytes = encode(42, RESIZE, &[80, 0, 24, 0]);
        let mut cursor = Cursor::new(bytes);
        let frame = read_frame(&mut cursor).await.unwrap().unwrap();
        assert_eq!(frame.channel, 42);
        assert_eq!(frame.kind, RESIZE);
        assert_eq!(frame.payload, vec![80, 0, 24, 0]);
        assert!(read_frame(&mut cursor).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn read_frame_rejects_oversized_payload() {
        let mut header = Vec::new();
        header.extend_from_slice(&1u32.to_le_bytes());
        header.push(DATA);
        header.extend_from_slice(&((MAX_PAYLOAD as u32) + 1).to_le_bytes());
        let mut cursor = Cursor::new(header);
        assert!(read_frame(&mut cursor).await.is_err());
    }

    #[test]
    fn allowlist_permits_only_expected_methods() {
        assert!(allowed_method("terminal.list"));
        assert!(allowed_method("terminal.send"));
        assert!(allowed_method("terminal.put"));
        assert!(!allowed_method("server.stop"));
        assert!(!allowed_method("hello"));
    }
}
