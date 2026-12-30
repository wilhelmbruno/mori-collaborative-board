//! Mori server: axum + tokio. See `docs/architecture/overview.md`.

pub mod app;
pub mod auth;
pub mod edits;
pub mod fanout;
pub mod hub;
pub mod invite;
pub mod limits;
pub mod migrations;
pub mod model;
pub mod oidc;
pub mod pg_storage;
pub mod protocol;
pub mod redis_hub;
pub mod rooms;
pub mod storage;
pub mod ws;
