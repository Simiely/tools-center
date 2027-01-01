// tool_health.rs - 回滚后旧版本健康校验 + 回滚结果附着到错误(禁止假阳性"已回滚")
use crate::error::AppError;
use crate::manager;
use crate::registry::ToolSpec;
use serde_json::Value;

pub struct HealthCheck {
    pub healthy: bool,
    pub error: String,
}

/// 回滚旧版本目录后,确认旧 app 真正重启且健康(调用方须持有 per-tool 锁)
pub async fn verify_tool_health_after_rollback_locked(tool: Option<&ToolSpec>) -> HealthCheck {
    let Some(tool) = tool else {
        return HealthCheck {
            healthy: false,
            error: "回滚后未找到工具".to_string(),
        };
    };
    if tool.type_ != "app" || tool.paused {
        return HealthCheck {
            healthy: true,
            error: String::new(),
        };
    }
    let rr = manager::restart_locked(&tool.id, Some(tool.clone())).await;
    if rr.healthy {
        HealthCheck {
            healthy: true,
            error: String::new(),
        }
    } else {
        HealthCheck {
            healthy: false,
            error: if rr.error.is_empty() {
                "回滚后旧版本健康检查未通过".to_string()
            } else {
                rr.error
            },
        }
    }
}

pub struct RollbackResult {
    pub attempted: bool,
    pub rolled_back: bool,
    pub rollback_healthy: bool,
    pub rollback_error: String,
    pub manual_intervention_required: bool,
}

impl RollbackResult {
    pub fn to_json(&self) -> Value {
        serde_json::json!({
            "attempted": self.attempted,
            "rolledBack": self.rolled_back,
            "rollbackHealthy": self.rollback_healthy,
            "rollbackError": self.rollback_error,
            "manualInterventionRequired": self.manual_intervention_required,
        })
    }
}

/// 把回滚结果写到错误对象,并生成统一的提示后缀
pub fn attach_rollback_result(err: &mut AppError, result: &RollbackResult, old_existed: bool, health_failure: bool) {
    err.extra
        .insert("rolledBack".to_string(), Value::Bool(result.rolled_back));
    err.extra
        .insert("rollbackHealthy".to_string(), Value::Bool(result.rollback_healthy));
    if !result.rollback_error.is_empty() {
        err.extra
            .insert("rollbackError".to_string(), Value::String(result.rollback_error.clone()));
    }
    if result.manual_intervention_required {
        err.extra
            .insert("manualInterventionRequired".to_string(), Value::Bool(true));
    }
    let base = err.message.clone();
    if result.rolled_back {
        if health_failure && !base.contains("已回滚旧版本") && !base.contains("已清理失败的新版本") {
            err.message = format!(
                "{}{}",
                base,
                if old_existed { "，已回滚旧版本" } else { "，已清理失败的新版本" }
            );
        }
    } else {
        let detail = if result.rollback_error.is_empty() {
            String::new()
        } else {
            format!("（{}）", result.rollback_error)
        };
        err.message = format!("{}；回滚未完全成功，需人工介入{}", base, detail);
    }
}
