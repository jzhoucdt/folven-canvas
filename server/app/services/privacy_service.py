"""Single shared privacy policy for private layers and private entities across server and MCP."""

from collections.abc import Callable
from typing import Any


def explicit_private_owner(mapping: Any) -> str | None:
    """Return explicit private owner ID from camelCase or legacy snake_case keys."""
    if not isinstance(mapping, dict):
        return None
    for key in ("privateOwnerUserId", "private_owner_user_id"):
        value = mapping.get(key)
        if value is not None:
            return value if isinstance(value, str) else ""
    return None


def layer_id(item: Any) -> str | None:
    if not isinstance(item, dict):
        return None
    value = item.get("layerId") or item.get("layer_id")
    return value if isinstance(value, str) else None


def owner_user_id(mapping: Any) -> str | None:
    """Return owner user ID from privateOwnerUserId, ownerUserId, or legacy snake_case equivalents."""
    if not isinstance(mapping, dict):
        return None
    if (owner := explicit_private_owner(mapping)) is not None:
        return owner
    for key in ("ownerUserId", "owner_user_id"):
        value = mapping.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def is_private_layer(layer: Any) -> bool:
    """Return True if layer metadata marks the layer as private."""
    if not isinstance(layer, dict):
        return False
    return (
        layer.get("visibility") == "private"
        or layer.get("private") is True
        or layer.get("isPrivate") is True
        or explicit_private_owner(layer) is not None
    )


def private_layer_owner(layer: Any) -> str | None:
    """Return the owner of a private layer ('' if private with unknown owner, None if not private)."""
    if not is_private_layer(layer):
        return None
    return owner_user_id(layer) or ""


def is_private_entity(value: Any) -> bool:
    """Return True if an entity payload carries entity-level privacy markers."""
    return is_private_layer(value)


def private_entity_owner(value: Any, layer: Any = None) -> str | None:
    """Return the private owner of an entity/value ('' if private with unknown owner, None if not private)."""
    if (owner := explicit_private_owner(value)) is not None:
        return owner
    layer_owner = private_layer_owner(layer)
    if is_private_entity(value):
        return owner_user_id(value) or layer_owner or ""
    return layer_owner


def is_owner_visible(owner: str | None, viewer: str | Callable[[str], bool] | None) -> bool:
    """Return True if an item with the given private owner (None = public) is visible to viewer."""
    if owner is None:
        return True
    if not owner:
        return False
    if callable(viewer):
        return bool(viewer(owner))
    return bool(viewer and owner == viewer)


def is_layer_visible(layer: Any, viewer: str | Callable[[str], bool] | None) -> bool:
    """Return True if a layer is visible to viewer."""
    return is_owner_visible(private_layer_owner(layer), viewer)


def is_private_layer_owned_by(layer: Any, user_id: str | None) -> bool:
    """Return True if layer is private and owned by user_id."""
    return bool(user_id and private_layer_owner(layer) == user_id)


def is_entity_visible(
    value: Any,
    viewer: str | Callable[[str], bool] | None,
    *,
    layer: Any = None,
    op: Any = None,
) -> bool:
    """Return True if an entity (and its layer / operation envelope) is visible to viewer."""
    if isinstance(op, dict):
        op_owner = explicit_private_owner(op)
        if op_owner is not None and not is_owner_visible(op_owner, viewer):
            return False
    if is_private_layer(layer) and not is_owner_visible(private_layer_owner(layer), viewer):
        return False
    if is_private_entity(value) and not is_owner_visible(private_entity_owner(value, layer), viewer):
        return False
    return True


def is_canvas_operation_visible(op: dict, viewer: str, *, layer: Any = None) -> bool:
    """Honor the canvas index's legacy entity ownership rules in addition to layer privacy."""
    value = op.get("value")
    owner = owner_user_id(value)
    if (owner is not None or is_private_entity(value)) and owner != viewer:
        return False
    return is_entity_visible(value, viewer, layer=layer, op=op)


def has_private_canvas_marker(value: Any) -> bool:
    """Recursively check whether an operation or payload contains any private canvas markers."""
    if isinstance(value, dict):
        if is_private_entity(value):
            return True
        return any(has_private_canvas_marker(child) for child in value.values())
    if isinstance(value, list):
        return any(has_private_canvas_marker(child) for child in value)
    return False
