// error.rs - 统一业务错误(状态码 + 提示 + 可选 code/额外字段)
use serde_json::{Map, Value};

#[derive(Debug, Clone)]
pub struct AppError {
    pub status: u16,
    pub message: String,
    pub code: Option<String>,
    pub extra: Map<String, Value>,
}

impl AppError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
            code: None,
            extra: Map::new(),
        }
    }
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(400, message)
    }
    pub fn new_500<E: std::fmt::Display>(message: E) -> Self {
        Self::new(500, message.to_string())
    }
    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        self.code = Some(code.into());
        self
    }
    pub fn with_extra(mut self, key: &str, value: Value) -> Self {
        self.extra.insert(key.to_string(), value);
        self
    }
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("ok".to_string(), Value::Bool(false));
        m.insert("error".to_string(), Value::String(self.message.clone()));
        if let Some(c) = &self.code {
            m.insert("code".to_string(), Value::String(c.clone()));
        }
        for (k, v) in &self.extra {
            m.insert(k.clone(), v.clone());
        }
        Value::Object(m)
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for AppError {}

impl From<String> for AppError {
    fn from(s: String) -> Self {
        AppError::bad_request(s)
    }
}
impl From<&str> for AppError {
    fn from(s: &str) -> Self {
        AppError::bad_request(s.to_string())
    }
}

pub type AppResult<T> = Result<T, AppError>;

pub fn map_err_400(e: impl ToString) -> AppError {
    AppError::bad_request(e.to_string())
}
