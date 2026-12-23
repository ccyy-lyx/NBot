//! 壳 ↔ 托管 Worker 私有继承管道协议（事项 74 · M1/S3）
//! 职责：
//! 1. 按行 JSON 读取 Worker 发出的取票请求、`worker.registered` 确认与 `worker.unregistered` 失联通知；
//! 2. 仅向对应托管子进程回传一次性短票或脱敏错误，绝不传递设备长期凭证、access token 或 CLI 令牌；
//! 3. 严格限制单行长度与字段集合，未知帧/超长帧/非法标识只记协议违例，不写日志泄露载荷。
//! 与 `packages/worker/src/cli.ts::createDeviceTicketPipeBridge` 的协议保持逐字段一致。

use crate::worker_storage::{is_base64url_len, is_canonical_uuid, is_canonical_version};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs::File;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use zeroize::Zeroize;

/// 单行管道消息上限（字节）；与 Worker 侧 16K 字符上限同口径并更保守。
pub const MAX_PIPE_LINE_BYTES: usize = 16 * 1024;
const MAX_ERROR_TEXT_CHARS: usize = 200;
/// 执行许可帧的 expiresInMs 上限：本机截止固定 15 秒，仅接受不超过 2 倍的合法宣传值。
pub const MAX_PERMIT_EXPIRES_IN_MS: u64 = 30_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PipeError {
    LineTooLong,
    InvalidUtf8,
    InvalidJson,
    UnknownMessage,
    InvalidFields(&'static str),
    InvalidTicket,
}

impl fmt::Display for PipeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PipeError::LineTooLong => write!(f, "管道消息超过长度上限"),
            PipeError::InvalidUtf8 => write!(f, "管道消息不是合法 UTF-8"),
            PipeError::InvalidJson => write!(f, "管道消息不是合法 JSON 对象"),
            PipeError::UnknownMessage => write!(f, "未知的管道消息类型"),
            PipeError::InvalidFields(field) => write!(f, "管道消息字段无效：{field}"),
            PipeError::InvalidTicket => write!(f, "连接票格式无效"),
        }
    }
}

impl std::error::Error for PipeError {}

/// Worker 上报的注册确认负载；字段与 `WorkerDeviceRegisteredSchema` 严格一致。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegisteredPayload {
    pub install_id: String,
    pub worker_node_id: String,
    pub revision: u64,
    pub connection_id: String,
}

impl RegisteredPayload {
    pub fn validate(&self) -> Result<(), PipeError> {
        if !is_canonical_uuid(&self.install_id) {
            return Err(PipeError::InvalidFields("installId"));
        }
        if !is_canonical_uuid(&self.worker_node_id) {
            return Err(PipeError::InvalidFields("workerNodeId"));
        }
        if self.revision == 0 {
            return Err(PipeError::InvalidFields("revision"));
        }
        if !is_canonical_uuid(&self.connection_id) {
            return Err(PipeError::InvalidFields("connectionId"));
        }
        Ok(())
    }
}

/// M2/S10 执行许可帧（`worker.permit_challenge` / `worker.permit_granted` 的转发负载）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermitFramePayload {
    pub connection_id: String,
    pub sequence: u64,
    pub challenge_id: String,
    pub expires_in_ms: u64,
}

impl PermitFramePayload {
    pub fn validate(&self) -> Result<(), PipeError> {
        if !is_canonical_uuid(&self.connection_id) {
            return Err(PipeError::InvalidFields("connectionId"));
        }
        if self.sequence == 0 {
            return Err(PipeError::InvalidFields("sequence"));
        }
        if !is_canonical_uuid(&self.challenge_id) {
            return Err(PipeError::InvalidFields("challengeId"));
        }
        if self.expires_in_ms == 0 || self.expires_in_ms > MAX_PERMIT_EXPIRES_IN_MS {
            return Err(PipeError::InvalidFields("expiresInMs"));
        }
        Ok(())
    }
}

/// 执行前持久关联负载：S9 原键（receiptStoreId/sessionId/clientMsgId/dispatchSeq/runId/stopEpoch）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobAcceptedPayload {
    pub receipt_store_id: String,
    pub session_id: String,
    pub client_msg_id: String,
    pub dispatch_seq: String,
    pub run_id: String,
    pub stop_epoch: String,
}

impl JobAcceptedPayload {
    pub fn validate(&self) -> Result<(), PipeError> {
        if !is_canonical_uuid(&self.receipt_store_id) {
            return Err(PipeError::InvalidFields("receiptStoreId"));
        }
        if !is_canonical_uuid(&self.session_id) {
            return Err(PipeError::InvalidFields("sessionId"));
        }
        if self.client_msg_id.is_empty()
            || self.client_msg_id.chars().count() > 64
            || self.client_msg_id.contains('\0')
        {
            return Err(PipeError::InvalidFields("clientMsgId"));
        }
        if !is_canonical_version(&self.dispatch_seq) || self.dispatch_seq == "0" {
            return Err(PipeError::InvalidFields("dispatchSeq"));
        }
        if !is_canonical_uuid(&self.run_id) {
            return Err(PipeError::InvalidFields("runId"));
        }
        if !is_canonical_version(&self.stop_epoch) {
            return Err(PipeError::InvalidFields("stopEpoch"));
        }
        Ok(())
    }
}

/// 从 Worker 收到的管道消息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkerPipeIncoming {
    TicketRequest { request_id: String },
    Registered(RegisteredPayload),
    Unregistered,
    PermitChallenge(PermitFramePayload),
    PermitGranted(PermitFramePayload),
    JobAccepted(JobAcceptedPayload),
    JobStarted { run_id: String },
    JobFinished { run_id: String, outcome: String },
}

fn ensure_exact_keys(
    object: &serde_json::Map<String, serde_json::Value>,
    allowed: &[&str],
) -> Result<(), PipeError> {
    if object.len() != allowed.len() {
        return Err(PipeError::InvalidFields("keys"));
    }
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(PipeError::InvalidFields("keys"));
        }
    }
    Ok(())
}

/// 严格解析一行 Worker 管道消息：拒绝未知字段、缺字段、非法 UUID 与多余顶层键。
pub fn parse_worker_line(line: &str) -> Result<WorkerPipeIncoming, PipeError> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Err(PipeError::InvalidJson);
    }
    if trimmed.len() > MAX_PIPE_LINE_BYTES {
        return Err(PipeError::LineTooLong);
    }
    let value: serde_json::Value =
        serde_json::from_str(trimmed).map_err(|_| PipeError::InvalidJson)?;
    let object = value.as_object().ok_or(PipeError::InvalidJson)?;
    let message_type = object
        .get("type")
        .and_then(|value| value.as_str())
        .ok_or(PipeError::InvalidFields("type"))?;
    match message_type {
        "ticket.request" => {
            ensure_exact_keys(object, &["type", "requestId"])?;
            let request_id = object
                .get("requestId")
                .and_then(|value| value.as_str())
                .ok_or(PipeError::InvalidFields("requestId"))?;
            if !is_canonical_uuid(request_id) {
                return Err(PipeError::InvalidFields("requestId"));
            }
            Ok(WorkerPipeIncoming::TicketRequest {
                request_id: request_id.to_string(),
            })
        }
        "worker.registered" => {
            ensure_exact_keys(object, &["type", "payload"])?;
            let payload_value = object
                .get("payload")
                .ok_or(PipeError::InvalidFields("payload"))?;
            let payload_object = payload_value
                .as_object()
                .ok_or(PipeError::InvalidFields("payload"))?;
            ensure_exact_keys(
                payload_object,
                &["installId", "workerNodeId", "revision", "connectionId"],
            )?;
            let payload: RegisteredPayload = serde_json::from_value(payload_value.clone())
                .map_err(|_| PipeError::InvalidFields("payload"))?;
            payload.validate()?;
            Ok(WorkerPipeIncoming::Registered(payload))
        }
        "worker.unregistered" => {
            ensure_exact_keys(object, &["type"])?;
            Ok(WorkerPipeIncoming::Unregistered)
        }
        "permit.challenge" | "permit.granted" => {
            ensure_exact_keys(
                object,
                &["type", "connectionId", "sequence", "challengeId", "expiresInMs"],
            )?;
            let connection_id = object
                .get("connectionId")
                .and_then(|value| value.as_str())
                .ok_or(PipeError::InvalidFields("connectionId"))?;
            let sequence = object
                .get("sequence")
                .and_then(|value| value.as_u64())
                .ok_or(PipeError::InvalidFields("sequence"))?;
            let challenge_id = object
                .get("challengeId")
                .and_then(|value| value.as_str())
                .ok_or(PipeError::InvalidFields("challengeId"))?;
            let expires_in_ms = object
                .get("expiresInMs")
                .and_then(|value| value.as_u64())
                .ok_or(PipeError::InvalidFields("expiresInMs"))?;
            let payload = PermitFramePayload {
                connection_id: connection_id.to_string(),
                sequence,
                challenge_id: challenge_id.to_string(),
                expires_in_ms,
            };
            payload.validate()?;
            Ok(if message_type == "permit.challenge" {
                WorkerPipeIncoming::PermitChallenge(payload)
            } else {
                WorkerPipeIncoming::PermitGranted(payload)
            })
        }
        "job.accepted" => {
            ensure_exact_keys(
                object,
                &[
                    "type",
                    "receiptStoreId",
                    "sessionId",
                    "clientMsgId",
                    "dispatchSeq",
                    "runId",
                    "stopEpoch",
                ],
            )?;
            let field = |name: &'static str| -> Result<&str, PipeError> {
                object
                    .get(name)
                    .and_then(|value| value.as_str())
                    .ok_or(PipeError::InvalidFields(name))
            };
            let payload = JobAcceptedPayload {
                receipt_store_id: field("receiptStoreId")?.to_string(),
                session_id: field("sessionId")?.to_string(),
                client_msg_id: field("clientMsgId")?.to_string(),
                dispatch_seq: field("dispatchSeq")?.to_string(),
                run_id: field("runId")?.to_string(),
                stop_epoch: field("stopEpoch")?.to_string(),
            };
            payload.validate()?;
            Ok(WorkerPipeIncoming::JobAccepted(payload))
        }
        "job.started" => {
            ensure_exact_keys(object, &["type", "runId"])?;
            let run_id = object
                .get("runId")
                .and_then(|value| value.as_str())
                .ok_or(PipeError::InvalidFields("runId"))?;
            if !is_canonical_uuid(run_id) {
                return Err(PipeError::InvalidFields("runId"));
            }
            Ok(WorkerPipeIncoming::JobStarted {
                run_id: run_id.to_string(),
            })
        }
        "job.finished" => {
            ensure_exact_keys(object, &["type", "runId", "outcome"])?;
            let run_id = object
                .get("runId")
                .and_then(|value| value.as_str())
                .ok_or(PipeError::InvalidFields("runId"))?;
            if !is_canonical_uuid(run_id) {
                return Err(PipeError::InvalidFields("runId"));
            }
            let outcome = object
                .get("outcome")
                .and_then(|value| value.as_str())
                .ok_or(PipeError::InvalidFields("outcome"))?;
            if !matches!(outcome, "done" | "error" | "aborted") {
                return Err(PipeError::InvalidFields("outcome"));
            }
            Ok(WorkerPipeIncoming::JobFinished {
                run_id: run_id.to_string(),
                outcome: outcome.to_string(),
            })
        }
        _ => Err(PipeError::UnknownMessage),
    }
}

/// 脱敏错误短句：去控制字符并截断，避免把任意载荷拼进回包。
fn sanitize_error_text(message: &str) -> String {
    let cleaned: String = message
        .chars()
        .filter(|ch| {
            let code = *ch as u32;
            !(code <= 0x1f || (0x7f..=0x9f).contains(&code))
        })
        .take(MAX_ERROR_TEXT_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "桌面壳未能提供连接票".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 编码 `ticket.response`（只含请求号与 43 位一次性短票）。
pub fn encode_ticket_response(request_id: &str, ticket: &str) -> Result<String, PipeError> {
    if !is_canonical_uuid(request_id) {
        return Err(PipeError::InvalidFields("requestId"));
    }
    if !is_base64url_len(ticket, 43) {
        return Err(PipeError::InvalidTicket);
    }
    let payload = serde_json::json!({
        "type": "ticket.response",
        "requestId": request_id,
        "ticket": ticket,
    });
    serde_json::to_string(&payload)
        .map(|text| format!("{text}\n"))
        .map_err(|_| PipeError::InvalidJson)
}

/// 编码 `ticket.error`（仅脱敏原因，不含任何凭证/票据）。
pub fn encode_ticket_error(request_id: &str, message: &str) -> String {
    let payload = serde_json::json!({
        "type": "ticket.error",
        "requestId": request_id,
        "error": sanitize_error_text(message),
    });
    format!(
        "{}\n",
        serde_json::to_string(&payload).unwrap_or_else(|_| {
            "{\"type\":\"ticket.error\",\"error\":\"桌面壳未能提供连接票\"}".to_string()
        })
    )
}

/// M2/S10：编码执行许可请求指令（壳 → Worker，由 Worker 立即向 Hub 发出 `worker.permit_request`）。
pub fn encode_permit_request(
    connection_id: &str,
    sequence: u64,
    challenge_id: &str,
) -> Result<String, PipeError> {
    if !is_canonical_uuid(connection_id) {
        return Err(PipeError::InvalidFields("connectionId"));
    }
    if sequence == 0 {
        return Err(PipeError::InvalidFields("sequence"));
    }
    if !is_canonical_uuid(challenge_id) {
        return Err(PipeError::InvalidFields("challengeId"));
    }
    let payload = serde_json::json!({
        "type": "permit.request",
        "connectionId": connection_id,
        "sequence": sequence,
        "challengeId": challenge_id,
    });
    serde_json::to_string(&payload)
        .map(|text| format!("{text}\n"))
        .map_err(|_| PipeError::InvalidJson)
}

/// M2/S10：编码武装指令（壳 → Worker）：仅在本机单调截止前有效，Worker 据此打开执行门并回确认。
pub fn encode_permit_arm(
    connection_id: &str,
    sequence: u64,
    challenge_id: &str,
    remaining_ms: u64,
) -> Result<String, PipeError> {
    if !is_canonical_uuid(connection_id) {
        return Err(PipeError::InvalidFields("connectionId"));
    }
    if sequence == 0 {
        return Err(PipeError::InvalidFields("sequence"));
    }
    if !is_canonical_uuid(challenge_id) {
        return Err(PipeError::InvalidFields("challengeId"));
    }
    if remaining_ms == 0 || remaining_ms > MAX_PERMIT_EXPIRES_IN_MS {
        return Err(PipeError::InvalidFields("remainingMs"));
    }
    let payload = serde_json::json!({
        "type": "permit.arm",
        "connectionId": connection_id,
        "sequence": sequence,
        "challengeId": challenge_id,
        "remainingMs": remaining_ms,
    });
    serde_json::to_string(&payload)
        .map(|text| format!("{text}\n"))
        .map_err(|_| PipeError::InvalidJson)
}

/// M2/S10：编码执行前登记回执（壳 → Worker）：只有落盘成功才放行执行。
pub fn encode_job_ack(run_id: &str, ok: bool) -> Result<String, PipeError> {
    if !is_canonical_uuid(run_id) {
        return Err(PipeError::InvalidFields("runId"));
    }
    let payload = serde_json::json!({
        "type": "job.ack",
        "runId": run_id,
        "ok": ok,
    });
    serde_json::to_string(&payload)
        .map(|text| format!("{text}\n"))
        .map_err(|_| PipeError::InvalidJson)
}

/// M2/S10：编码待补证会话集（壳 → Worker）：命中会话不得用普通 abort_ack 代替停工证据。
pub fn encode_stop_pending(session_ids: &[String]) -> Result<String, PipeError> {
    if session_ids.len() > 512
        || session_ids.iter().any(|session_id| !is_canonical_uuid(session_id))
    {
        return Err(PipeError::InvalidFields("sessions"));
    }
    let payload = serde_json::json!({
        "type": "stop.pending",
        "sessions": session_ids,
    });
    serde_json::to_string(&payload)
        .map(|text| format!("{text}\n"))
        .map_err(|_| PipeError::InvalidJson)
}

/// M2/S10：编码补证已获中枢确认通知（壳 → Worker）：Worker 据此推进本地账本水位并解除阻塞。
pub fn encode_stop_confirmed(
    session_id: &str,
    stop_epoch: &str,
    outcome: &str,
) -> Result<String, PipeError> {
    if !is_canonical_uuid(session_id) {
        return Err(PipeError::InvalidFields("sessionId"));
    }
    if !is_canonical_version(stop_epoch) || stop_epoch == "0" {
        return Err(PipeError::InvalidFields("stopEpoch"));
    }
    if !matches!(outcome, "interrupted" | "canceled") {
        return Err(PipeError::InvalidFields("outcome"));
    }
    let payload = serde_json::json!({
        "type": "stop.confirmed",
        "sessionId": session_id,
        "stopEpoch": stop_epoch,
        "outcome": outcome,
    });
    serde_json::to_string(&payload)
        .map(|text| format!("{text}\n"))
        .map_err(|_| PipeError::InvalidJson)
}

/// 管道调用方回调；由 WorkerSupervisor 实现代际复核、取票与在线状态更新。
pub trait PipeEventHandler: Send + Sync {
    /// 处理一次取票请求：成功返回 43 位一次性票，失败返回脱敏原因。
    fn on_ticket_request(&self, request_id: &str) -> Result<String, String>;
    /// 在把票据真正写入管道前的提交点复核（当前代际与当前托管进程仍有效）。
    fn confirm_ticket_writable(&self, _request_id: &str) -> bool {
        true
    }
    /// 收到本管道的注册确认（调用方必须核对安装号、连接号与当前代际）。
    fn on_registered(&self, payload: RegisteredPayload);
    /// 收到本管道的失联通知。
    fn on_unregistered(&self);
    /// 解析到非法/未知帧或超长行；调用方应安全停止或拒绝该连接。
    fn on_protocol_violation(&self, reason: &str);
    /// 管道 EOF/读写错误/子进程退出：调用方应清理在线标志并停进程。
    fn on_channel_closed(&self);
    /// M2/S10：Hub 执行许可挑战（Worker 转发）；壳以自身单调时钟决定是否请求。
    fn on_permit_challenge(&self, _payload: PermitFramePayload) {}
    /// M2/S10：Hub 执行许可授予（Worker 转发）；壳核对连接代/序号/本机截止后武装执行门。
    fn on_permit_granted(&self, _payload: PermitFramePayload) {}
    /// M2/S10：Worker 在执行前登记派发原键；壳持久落盘后才放行。
    fn on_job_accepted(&self, _payload: JobAcceptedPayload) {}
    /// M2/S10：Worker 已持久记录开始执行证明。
    fn on_job_started(&self, _run_id: &str) {}
    /// M2/S10：Worker 本轮结束（正常完成/失败/中止）。
    fn on_job_finished(&self, _run_id: &str, _outcome: &str) {}
}

/// 父端写管道：串行化单行 JSON 写入（stdin），不缓存票据。
pub struct PipeWriter {
    writer: Mutex<Option<File>>,
}

impl PipeWriter {
    pub fn new(file: File) -> Self {
        Self {
            writer: Mutex::new(Some(file)),
        }
    }

    /// 写入一条已编码的单行消息；超过上限直接拒绝。
    pub fn write_line(&self, line: &str) -> std::io::Result<()> {
        if line.len() > MAX_PIPE_LINE_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "pipe line exceeds limit",
            ));
        }
        let mut guard = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(file) = guard.as_mut() else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotConnected,
                "pipe closed",
            ));
        };
        file.write_all(line.as_bytes())?;
        file.flush()
    }

    /// 主动关闭写端（幂等），让子进程读到 EOF。
    pub fn close(&self) {
        let mut guard = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.take();
    }
}

/// 在后台线程读取 Worker stdout 管道；按行解析、分发事件并回写票据应答。
pub fn spawn_pipe_reader(
    reader: File,
    writer: Arc<PipeWriter>,
    handler: Arc<dyn PipeEventHandler>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut input = reader;
        let mut pending: Vec<u8> = Vec::with_capacity(4096);
        let mut chunk = [0u8; 4096];
        let mut overflow = false;

        'read: loop {
            let bytes_read = match input.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => count,
                Err(_) => break,
            };
            for &byte in &chunk[..bytes_read] {
                if byte == b'\n' {
                    if overflow {
                        overflow = false;
                        pending.clear();
                        handler.on_protocol_violation("line_too_long");
                        continue;
                    }
                    let mut raw_line = std::mem::take(&mut pending);
                    if raw_line.last() == Some(&b'\r') {
                        raw_line.pop();
                    }
                    if raw_line.is_empty() {
                        continue;
                    }
                    let mut line = match String::from_utf8(raw_line) {
                        Ok(text) => text,
                        Err(_) => {
                            handler.on_protocol_violation("invalid_utf8");
                            continue;
                        }
                    };
                    match parse_worker_line(&line) {
                        Ok(WorkerPipeIncoming::TicketRequest { request_id }) => {
                            let response = match handler.on_ticket_request(&request_id) {
                                Ok(mut ticket) => {
                                    // 写管道前的最后提交点复核：切代/进程更换后不再交付票据。
                                    let writable = handler.confirm_ticket_writable(&request_id);
                                    let encoded = if writable {
                                        encode_ticket_response(&request_id, &ticket)
                                    } else {
                                        Err(PipeError::InvalidTicket)
                                    };
                                    ticket.zeroize();
                                    match encoded {
                                        Ok(line) => line,
                                        Err(_) => {
                                            if writable {
                                                encode_ticket_error(
                                                    &request_id,
                                                    "桌面壳返回了格式无效的连接票",
                                                )
                                            } else {
                                                encode_ticket_error(
                                                    &request_id,
                                                    "会话已切换，请重试",
                                                )
                                            }
                                        }
                                    }
                                }
                                Err(reason) => encode_ticket_error(&request_id, &reason),
                            };
                            if writer.write_line(&response).is_err() {
                                line.zeroize();
                                break 'read;
                            }
                            let mut response = response;
                            response.zeroize();
                        }
                        Ok(WorkerPipeIncoming::Registered(payload)) => {
                            handler.on_registered(payload);
                        }
                        Ok(WorkerPipeIncoming::Unregistered) => {
                            handler.on_unregistered();
                        }
                        Ok(WorkerPipeIncoming::PermitChallenge(payload)) => {
                            handler.on_permit_challenge(payload);
                        }
                        Ok(WorkerPipeIncoming::PermitGranted(payload)) => {
                            handler.on_permit_granted(payload);
                        }
                        Ok(WorkerPipeIncoming::JobAccepted(payload)) => {
                            handler.on_job_accepted(payload);
                        }
                        Ok(WorkerPipeIncoming::JobStarted { run_id }) => {
                            handler.on_job_started(&run_id);
                        }
                        Ok(WorkerPipeIncoming::JobFinished { run_id, outcome }) => {
                            handler.on_job_finished(&run_id, &outcome);
                        }
                        Err(error) => {
                            handler.on_protocol_violation(&error.to_string());
                        }
                    }
                    line.zeroize();
                    continue;
                }
                if overflow {
                    continue;
                }
                pending.push(byte);
                if pending.len() > MAX_PIPE_LINE_BYTES {
                    overflow = true;
                    pending.clear();
                }
            }
        }
        handler.on_channel_closed();
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_whitelisted_messages() {
        let request = format!(
            "{{\"type\":\"ticket.request\",\"requestId\":\"{}\"}}",
            "11111111-1111-4111-8111-111111111111"
        );
        assert_eq!(
            parse_worker_line(&request).unwrap(),
            WorkerPipeIncoming::TicketRequest {
                request_id: "11111111-1111-4111-8111-111111111111".to_string()
            }
        );
        let registered = format!(
            "{{\"type\":\"worker.registered\",\"payload\":{{\"installId\":\"{}\",\"workerNodeId\":\"{}\",\"revision\":1,\"connectionId\":\"{}\"}}}}",
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
            "33333333-3333-4333-8333-333333333333"
        );
        assert!(matches!(
            parse_worker_line(&registered).unwrap(),
            WorkerPipeIncoming::Registered(_)
        ));
        assert!(parse_worker_line("{\"type\":\"worker.unregistered\"}").is_ok());
        // 额外字段、非 UUID 与超长行一律拒绝
        assert!(parse_worker_line("{\"type\":\"ticket.request\",\"requestId\":\"not-uuid\"}").is_err());
        assert!(parse_worker_line(
            "{\"type\":\"ticket.request\",\"requestId\":\"11111111-1111-4111-8111-111111111111\",\"ticket\":\"x\"}"
        )
        .is_err());
        assert!(parse_worker_line("{\"type\":\"unknown\"}").is_err());
        assert_eq!(
            parse_worker_line(&"x".repeat(MAX_PIPE_LINE_BYTES + 1)).unwrap_err(),
            PipeError::LineTooLong
        );
    }

    #[test]
    fn ticket_response_contains_only_request_and_ticket() {
        let ticket = "A".repeat(43);
        let line = encode_ticket_response("11111111-1111-4111-8111-111111111111", &ticket).unwrap();
        let value: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        let object = value.as_object().unwrap();
        assert_eq!(object.len(), 3);
        assert_eq!(object.get("type").unwrap(), "ticket.response");
        assert_eq!(object.get("ticket").unwrap(), &ticket);
        assert!(encode_ticket_response("11111111-1111-4111-8111-111111111111", "short").is_err());
    }

    #[test]
    fn ticket_error_is_sanitized_and_bounded() {
        let line = encode_ticket_error(
            "11111111-1111-4111-8111-111111111111",
            "需要主人重新配对\u{0007}\n",
        );
        let value: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        let error = value.get("error").unwrap().as_str().unwrap();
        assert_eq!(error, "需要主人重新配对");
        assert!(error.len() <= MAX_ERROR_TEXT_CHARS * 4);
    }
}
