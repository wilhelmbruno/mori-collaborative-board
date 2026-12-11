//! Board document model.
//!
//! Types that mirror the native board JSON format described in
//! `docs/architecture/board-format.md`. These are the serialization types;
//! the storage adapter and wire protocol both build on top of them.
//!
//! Serialization targets `serde` with `#[serde(rename_all = "camelCase")]`,
//! matching the on-disk JSON field names.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// A stable, unique element/group identifier. Clients generate these,
/// so a plain string is used (typically a UUID).
pub type Id = String;

/// A 2D point in board coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// Stroke style for an element's outline.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stroke {
    /// Color as `#RRGGBB` or `#RRGGBBAA`.
    pub color: String,
    /// Stroke width in pixels.
    pub width: f64,
    /// Opacity in `0.0..=1.0`.
    pub opacity: f64,
}

/// Fill style for an element's interior.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fill {
    /// Fill color; `"transparent"` means no fill (or use `None`).
    pub color: String,
    /// Opacity in `0.0..=1.0`.
    pub opacity: f64,
}

/// Text content, either a standalone text element or an embedded label.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextStyle {
    pub text: String,
    #[serde(default)]
    pub font_family: Option<String>,
    #[serde(default = "default_font_size")]
    pub font_size: f64,
    #[serde(default)]
    pub font_weight: Option<FontWeight>,
    #[serde(default)]
    pub baseline: Option<f64>,
    #[serde(default)]
    pub horizontal_align: HorizontalAlign,
    #[serde(default)]
    pub vertical_align: VerticalAlign,
}

const fn default_font_size() -> f64 {
    20.0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FontWeight {
    Normal,
    Bold,
}

impl Default for FontWeight {
    fn default() -> Self {
        FontWeight::Normal
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HorizontalAlign {
    #[default]
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VerticalAlign {
    #[default]
    Top,
    Middle,
    Bottom,
}

/// Arrowhead style on a connector endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Arrowhead {
    #[default]
    None,
    Solid,
    Open,
    Diamond,
    Circle,
}

/// A board document (the full serialized drawing).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    #[serde(rename = "$schema", default = "default_schema")]
    pub schema: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub version: u32,
    pub id: Uuid,
    #[serde(default = "default_title")]
    pub title: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub elements: Vec<Element>,
    #[serde(default)]
    pub groups: Vec<Group>,
}

fn default_schema() -> String {
    "https://mori.example/schemas/board-v1.json".to_string()
}

fn default_title() -> String {
    "Untitled".to_string()
}

/// A group definition. Grouping is flat and non-hierarchical: elements
/// reference a group by its id via [`Element::group_id`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub id: Id,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Geometry shared by bounding-box shapes (`rectangle`, `ellipse`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A board element, discriminated by [`ElementShape`] under `type`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Element {
    Rectangle(Rectangle),
    Ellipse(Ellipse),
    Line(Line),
    Text(Text),
    #[serde(rename = "freehand")]
    Freehand(Freehand),
}

impl Element {
    /// The element's stable id.
    pub fn id(&self) -> &str {
        match self {
            Element::Rectangle(e) => &e.base.id,
            Element::Ellipse(e) => &e.base.id,
            Element::Line(e) => &e.base.id,
            Element::Text(e) => &e.base.id,
            Element::Freehand(e) => &e.base.id,
        }
    }

    /// The element's group id, if any.
    pub fn group_id(&self) -> Option<&Id> {
        match self {
            Element::Rectangle(e) => e.base.group_id.as_ref(),
            Element::Ellipse(e) => e.base.group_id.as_ref(),
            Element::Line(e) => e.base.group_id.as_ref(),
            Element::Text(e) => e.base.group_id.as_ref(),
            Element::Freehand(e) => e.base.group_id.as_ref(),
        }
    }

    /// Set (or clear) the element's group id.
    pub fn set_group_id(&mut self, group_id: Option<Id>) {
        let base = match self {
            Element::Rectangle(e) => &mut e.base,
            Element::Ellipse(e) => &mut e.base,
            Element::Line(e) => &mut e.base,
            Element::Text(e) => &mut e.base,
            Element::Freehand(e) => &mut e.base,
        };
        base.group_id = group_id;
    }
}

/// Fields common to every element. Note: the optional embedded text *label*
/// lives on the shape variants, not here, because the standalone `Text`
/// element uses the `text` key for its literal content.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementBase {
    pub id: Id,
    #[serde(default)]
    pub rotation: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke: Option<Stroke>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill: Option<Fill>,
    /// Opaque, extension-owned metadata. Mori never interprets it; it is stored
    /// and returned verbatim so a client extension can tag the elements it
    /// renders itself (see `docs/extensions.md`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<Id>,
}

/// A rectangle element.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rectangle {
    #[serde(flatten)]
    pub base: ElementBase,
    #[serde(flatten)]
    pub bounds: Bounds,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<TextStyle>,
}

/// An ellipse element.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ellipse {
    #[serde(flatten)]
    pub base: ElementBase,
    #[serde(flatten)]
    pub bounds: Bounds,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<TextStyle>,
}

/// A connector endpoint attached to another element. The connector's `points`
/// stay the source of truth for geometry; the binding is resolved by clients
/// whenever the target changes (the point follows the target). A missing `side`
/// means automatic (the boundary point facing the other end).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorBinding {
    /// The element this endpoint is attached to.
    pub element_id: Id,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side: Option<ConnectorSide>,
    /// Exact attachment point, normalized to the target's bounds (`0..1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<Point>,
}

/// A fixed attachment side on the target element.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectorSide {
    Top,
    Right,
    Bottom,
    Left,
    Center,
}

/// A connector. Arrowheads are optional styling on either endpoint.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    #[serde(flatten)]
    pub base: ElementBase,
    /// Exactly two points: start and end.
    pub points: [Point; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_binding: Option<ConnectorBinding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_binding: Option<ConnectorBinding>,
    #[serde(default)]
    pub start_arrowhead: Arrowhead,
    #[serde(default)]
    pub end_arrowhead: Arrowhead,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<TextStyle>,
}

/// A standalone text element (see also `text` labels embedded in other elements).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Text {
    #[serde(flatten)]
    pub base: ElementBase,
    /// Top-left corner of the bounding box.
    pub x: f64,
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
    #[serde(flatten)]
    pub text: TextStyle,
}

/// A freehand stroke. **Deferred to a later phase**; reserved so the
/// format can grow without a version bump.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Freehand {
    #[serde(flatten)]
    pub base: ElementBase,
    /// Two or more points.
    pub points: Vec<Point>,
    #[serde(default = "default_smooth")]
    pub smooth: bool,
}

const fn default_smooth() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_extension_meta_verbatim() {
        let json = serde_json::json!({
            "type": "rectangle",
            "id": "n1",
            "x": 0.0,
            "y": 0.0,
            "width": 10.0,
            "height": 10.0,
            "meta": { "extension": "postit", "nested": [1, 2] }
        });
        let element: Element = serde_json::from_value(json).expect("element parses");
        let stored = serde_json::to_value(&element).expect("element serialises");
        assert_eq!(stored["meta"]["extension"], "postit");
        assert_eq!(stored["meta"]["nested"][1], 2);
    }

    #[test]
    fn elements_without_meta_serialise_without_the_field() {
        let element = Element::Rectangle(Rectangle {
            base: ElementBase {
                id: "r1".to_string(),
                rotation: 0.0,
                stroke: None,
                fill: None,
                meta: None,
                group_id: None,
            },
            bounds: Bounds {
                x: 0.0,
                y: 0.0,
                width: 10.0,
                height: 10.0,
            },
            text: None,
        });
        let stored = serde_json::to_value(&element).expect("element serialises");
        assert!(stored.get("meta").is_none());
    }

    #[test]
    fn round_trips_a_connector_binding() {
        let line = Element::Line(Line {
            base: ElementBase {
                id: "l1".to_string(),
                rotation: 0.0,
                stroke: None,
                fill: None,
                meta: None,
                group_id: None,
            },
            points: [Point { x: 10.0, y: 20.0 }, Point { x: 210.0, y: 120.0 }],
            start_binding: None,
            end_binding: Some(ConnectorBinding {
                element_id: "r1".to_string(),
                side: Some(ConnectorSide::Top),
                anchor: Some(Point { x: 0.25, y: 0.0 }),
            }),
            start_arrowhead: Arrowhead::None,
            end_arrowhead: Arrowhead::Solid,
            text: None,
        });

        let json = serde_json::to_value(&line).unwrap();
        assert_eq!(json["endBinding"]["elementId"], "r1");
        assert_eq!(json["endBinding"]["side"], "top");
        assert_eq!(json["endBinding"]["anchor"]["x"], 0.25);
        assert!(json.get("startBinding").is_none());

        let parsed: Element = serde_json::from_value(json).unwrap();
        assert_eq!(parsed, line);
    }

    #[test]
    fn round_trips_a_board() {
        let board = Board {
            schema: default_schema().to_string(),
            kind: "mori.board".to_string(),
            version: 1,
            id: Uuid::nil(),
            title: "Example".to_string(),
            created_at: chrono::TimeZone::timestamp_opt(&Utc, 0, 0).unwrap(),
            updated_at: chrono::TimeZone::timestamp_opt(&Utc, 60, 0).unwrap(),
            elements: vec![
                Element::Rectangle(Rectangle {
                    base: ElementBase {
                        id: "r1".to_string(),
                        rotation: 0.0,
                        stroke: Some(Stroke {
                            color: "#1e1e1e".to_string(),
                            width: 2.0,
                            opacity: 1.0,
                        }),
                        fill: Some(Fill {
                            color: "#fff3bf".to_string(),
                            opacity: 1.0,
                        }),
                        meta: None,
                        group_id: Some("g1".to_string()),
                    },
                    bounds: Bounds {
                        x: 100.0,
                        y: 120.0,
                        width: 240.0,
                        height: 120.0,
                    },
                    text: Some(TextStyle {
                        text: "Q3 plan".to_string(),
                        font_family: Some("sans-serif".to_string()),
                        font_size: 20.0,
                        font_weight: Some(FontWeight::Normal),
                        baseline: Some(24.0),
                        horizontal_align: HorizontalAlign::Center,
                        vertical_align: VerticalAlign::Middle,
                    }),
                }),
                Element::Line(Line {
                    base: ElementBase {
                        id: "l1".to_string(),
                        rotation: 0.0,
                        stroke: None,
                        fill: None,
                        meta: None,
                        group_id: None,
                    },
                    points: [Point { x: 0.0, y: 0.0 }, Point { x: 300.0, y: 200.0 }],
                    start_binding: None,
                    end_binding: None,
                    start_arrowhead: Arrowhead::None,
                    end_arrowhead: Arrowhead::Solid,
                    text: None,
                }),
            ],
            groups: vec![Group {
                id: "g1".to_string(),
                label: None,
            }],
        };

        let json = serde_json::to_string(&board).unwrap();
        let parsed: Board = serde_json::from_str(&json).unwrap();
        assert_eq!(board, parsed);
        assert_eq!(parsed.elements.len(), 2);
    }

    #[test]
    fn round_trips_a_text_element() {
        let element = Element::Text(Text {
            base: ElementBase {
                id: "t1".to_string(),
                rotation: 0.0,
                stroke: None,
                fill: None,
                meta: None,
                group_id: None,
            },
            x: 10.0,
            y: 20.0,
            width: Some(100.0),
            height: Some(24.0),
            text: TextStyle {
                text: "Hello".to_string(),
                font_family: Some("sans-serif".to_string()),
                font_size: 20.0,
                font_weight: None,
                baseline: Some(18.0),
                horizontal_align: HorizontalAlign::Left,
                vertical_align: VerticalAlign::Top,
            },
        });

        let json = serde_json::to_string(&element).unwrap();
        let parsed: Element = serde_json::from_str(&json).unwrap();
        assert_eq!(element, parsed);
    }
}
