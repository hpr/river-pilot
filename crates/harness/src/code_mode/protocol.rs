use std::io::{self, Read, Write};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const WORKER_FLAG: &str = "--river-pilot-code-mode-worker";
pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 24 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    pub heap_bytes: usize,
    pub stack_bytes: usize,
    pub cpu_time_ms: u64,
    pub max_source_bytes: usize,
    pub max_output_chars: usize,
    pub max_images: usize,
    pub max_callbacks: usize,
    #[serde(default = "default_max_queued_write_bytes")]
    pub max_queued_write_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            heap_bytes: 128 * 1024 * 1024,
            stack_bytes: 256 * 1024,
            cpu_time_ms: 30_000,
            max_source_bytes: 1024 * 1024,
            max_output_chars: 40_000,
            max_images: 8,
            max_callbacks: 256,
            max_queued_write_bytes: default_max_queued_write_bytes(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecStepState {
    Running,
    WaitingApproval,
    Done,
    Error,
    Halted,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecTraceEntry {
    pub seq: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub tool: String,
    pub summary: String,
    pub state: ExecStepState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCatalogEntry {
    pub name: String,
    pub group: String,
    pub signature: String,
    pub summary: String,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillCatalogEntry {
    pub name: String,
    pub scope: String,
    pub description: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostToWorker {
    Start {
        protocol_version: u32,
        source: String,
        #[serde(default)]
        catalog: Vec<ToolCatalogEntry>,
        #[serde(default)]
        skills: Vec<SkillCatalogEntry>,
        #[serde(default)]
        limits: Limits,
    },
    CallResult {
        id: String,
        ok: bool,
        payload: Value,
    },
    TimerFired {
        id: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WorkerToHost {
    Call {
        id: String,
        name: String,
        #[serde(default)]
        arguments: Value,
        #[serde(default)]
        line: Option<u32>,
    },
    Text {
        value: String,
    },
    Image {
        data_url: String,
    },
    SetTimer {
        id: String,
        delay_ms: u64,
    },
    ClearTimer {
        id: String,
    },
    Done {
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        error_line: Option<u32>,
    },
}

pub fn encode_frame<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    serde_json::to_vec(value).context("serializing code-mode frame")
}

pub fn write_frame_sync<W: Write, T: Serialize>(writer: &mut W, value: &T) -> Result<()> {
    let bytes = encode_frame(value)?;
    ensure!(
        bytes.len() <= MAX_FRAME_BYTES,
        "code-mode frame size {} exceeds {MAX_FRAME_BYTES} bytes",
        bytes.len()
    );
    let len = u32::try_from(bytes.len()).context("frame length exceeds u32")?;
    writer.write_all(&len.to_be_bytes())?;
    writer.write_all(&bytes)?;
    writer.flush()?;
    Ok(())
}

pub fn read_frame_sync<R: Read, T: DeserializeOwned>(reader: &mut R) -> Result<Option<T>> {
    let mut header = [0u8; 4];
    match reader.read_exact(&mut header) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err).context("reading code-mode frame header"),
    }
    let len = u32::from_be_bytes(header) as usize;
    if len > MAX_FRAME_BYTES {
        bail!("code-mode frame size {len} exceeds {MAX_FRAME_BYTES} bytes");
    }
    let mut buf = vec![0u8; len];
    reader
        .read_exact(&mut buf)
        .context("reading code-mode frame body")?;
    let parsed = serde_json::from_slice(&buf).context("decoding code-mode frame JSON")?;
    Ok(Some(parsed))
}

pub async fn write_encoded_frame_async<W: AsyncWrite + Unpin>(
    writer: &mut W,
    bytes: &[u8],
) -> Result<()> {
    ensure!(
        bytes.len() <= MAX_FRAME_BYTES,
        "code-mode frame size {} exceeds {MAX_FRAME_BYTES} bytes",
        bytes.len()
    );
    let len = u32::try_from(bytes.len()).context("frame length exceeds u32")?;
    writer.write_all(&len.to_be_bytes()).await?;
    writer.write_all(bytes).await?;
    writer.flush().await?;
    Ok(())
}

pub async fn write_frame_async<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
) -> Result<()> {
    let bytes = encode_frame(value)?;
    write_encoded_frame_async(writer, &bytes).await
}

pub async fn read_frame_async<R: AsyncRead + Unpin, T: DeserializeOwned>(
    reader: &mut R,
) -> Result<Option<T>> {
    let mut header = [0u8; 4];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err).context("reading code-mode frame header"),
    }
    let len = u32::from_be_bytes(header) as usize;
    if len > MAX_FRAME_BYTES {
        bail!("code-mode frame size {len} exceeds {MAX_FRAME_BYTES} bytes");
    }
    let mut buf = vec![0u8; len];
    reader
        .read_exact(&mut buf)
        .await
        .context("reading code-mode frame body")?;
    let parsed = serde_json::from_slice(&buf).context("decoding code-mode frame JSON")?;
    Ok(Some(parsed))
}

pub const DEFAULT_MAX_QUEUED_WRITE_BYTES: usize = 64 * 1024 * 1024;

fn default_max_queued_write_bytes() -> usize {
    DEFAULT_MAX_QUEUED_WRITE_BYTES
}
