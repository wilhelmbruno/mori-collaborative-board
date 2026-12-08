//! Board document model (re-export).
//!
//! See `model/board.rs` for the authoritative definitions.

mod board;

pub use board::{
    Arrowhead, Board, Bounds, Element, ElementBase, Ellipse, Fill, FontWeight, Freehand, Group,
    HorizontalAlign, Line, Point, Rectangle, Stroke, Text, TextStyle, VerticalAlign,
};
