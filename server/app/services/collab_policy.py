"""Access and export rules for workspace collaboration links."""

import os
import time

from .acl_service import ROLE_ORDER

_ROLE_RANK = {role: index for index, role in enumerate(ROLE_ORDER)}


def _higher_role(first, second):
    if first is None:
        return second
    if second is None:
        return first
    return first if _ROLE_RANK.get(first, len(ROLE_ORDER)) <= _ROLE_RANK.get(second, len(ROLE_ORDER)) else second


def public_anon_share_allowed() -> bool:
    """ALLOW_PUBLIC_ANON_SHARE takes precedence over INKOS_ALLOW_PUBLIC_ANON_SHARE; unset defaults true."""
    raw = os.getenv("ALLOW_PUBLIC_ANON_SHARE")
    if raw is None:
        raw = os.getenv("INKOS_ALLOW_PUBLIC_ANON_SHARE")
    return raw is None or raw.strip().lower() not in {"0", "false", "no", "off"}


def public_anon_share_disabled_detail() -> dict:
    return {"code": "PUBLIC_ANON_SHARE_DISABLED", "detail": "Anonymous public shares are disabled"}


def explicit_role(db, workspace_id, account, *, run=None):
    if not account:
        return None
    if run is None:
        with db.transaction() as read:
            return explicit_role(db, workspace_id, account, run=read)
    row = run(
        """SELECT e.role FROM acl_entries e JOIN acl_nodes n ON e.node_id = n.id
           WHERE n.res_kind = 'workspace' AND n.res_id = ? AND e.principal_kind = 'user'
             AND e.principal_id = ? AND (e.expires_at IS NULL OR e.expires_at > ?)""",
        (workspace_id, account, int(time.time())),
    ).fetchone()
    return row["role"] if row else None


def share_role(db, share, account, *, run=None):
    if account == share["owner"]:
        return "owner"
    mode = share.get("link_access")
    if mode is None:
        return "editor" if share["permission"] == "edit" else "viewer"
    if mode not in {"invited_only", "public_view", "auth_view", "auth_edit"}:
        return None
    if mode == "public_view":
        link_role = "viewer"
    elif mode == "auth_view" and account:
        link_role = "viewer"
    elif mode == "auth_edit" and account:
        link_role = "editor"
    else:
        link_role = None
    member_role = explicit_role(db, share["workspace_id"], account, run=run)
    return _higher_role(member_role, link_role)


def link_access(share):
    if not share or share["revoked_at"] is not None:
        return "off"
    return share.get("link_access") or ("auth_edit" if share["permission"] == "edit" else "public_view")


def can_fork_export(share, role=None):
    if role == "owner":
        return True
    if share and share.get("allow_fork_export") is not None:
        return bool(share["allow_fork_export"])
    return link_access(share) == "auth_edit" or role in {"editor", "admin"}
