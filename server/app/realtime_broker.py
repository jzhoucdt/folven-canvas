"""Pluggable pub/sub broker for multi-worker room and P2P signaling fanout."""

from __future__ import annotations

from abc import ABC, abstractmethod
import asyncio
from collections import defaultdict, deque
from collections.abc import Awaitable, Callable
from inspect import isawaitable
import json
import logging
import os
from secrets import token_hex
from threading import Lock
from time import monotonic
from typing import Any
from uuid import uuid4

from .config import realtime_redis_url

ROOM_CHANNEL = "rooms"
P2P_CHANNEL = "p2p"

BrokerHandler = Callable[[dict[str, Any]], Awaitable[None] | None]

_LOGGER = logging.getLogger(__name__)
_DEFAULT_PREFIX = "inkos:realtime"
_REDIS_TIMEOUT_SECONDS = 5
_PUBLISH_DRAIN_TIMEOUT_SECONDS = 10
_ROOM_SLOT_TTL_MS = 90_000
_ROOM_SLOT_RENEW_SECONDS = 30

_RESERVE_ROOM_SLOT = """
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local slot = ARGV[1]
local limit = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if not redis.call('ZSCORE', KEYS[1], slot) then
    if redis.call('ZCARD', KEYS[1]) >= limit then
        return 0
    end
    local prefix = string.match(slot, '^([^:]+:)')
    if prefix then
        for _, member in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
            if string.sub(member, 1, #prefix) == prefix then
                return 2
            end
        end
    end
end
redis.call('ZADD', KEYS[1], now + ttl, slot)
redis.call('PEXPIRE', KEYS[1], ttl)
return 1
"""

_RENEW_ROOM_SLOTS = """
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local ttl = tonumber(ARGV[1])
local lost = {}
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
for i = 2, #ARGV do
    local slot = ARGV[i]
    if redis.call('ZSCORE', KEYS[1], slot) then
        redis.call('ZADD', KEYS[1], now + ttl, slot)
    else
        table.insert(lost, slot)
    end
end
if #lost < #ARGV - 1 then
    redis.call('PEXPIRE', KEYS[1], ttl)
end
return lost
"""


class RoomClientIdInUse(Exception):
    """A live shared room connection already holds the requested client ID."""


class RealtimeBroker(ABC):
    """Minimal async pub/sub abstraction for relaying real-time state across workers."""

    is_shared: bool = False

    def __init__(self, *, worker_id: str | None = None):
        self.worker_id: str = worker_id or uuid4().hex
        self._subscribers: dict[str, list[BrokerHandler]] = defaultdict(list)
        self._publish_lock = Lock()
        self._pending_events: deque[tuple[str, dict[str, Any]]] = deque()
        self._publisher_task: asyncio.Task[None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def subscribe(self, channel: str, handler: BrokerHandler) -> Callable[[], None]:
        """Register a handler for remote events on *channel* and return an unsubscribe callback."""
        handlers = self._subscribers[channel]
        handlers.append(handler)

        def unsubscribe() -> None:
            try:
                handlers.remove(handler)
            except ValueError:
                pass

        return unsubscribe

    async def start(self) -> None:
        """Bind scheduled publishes to the application event loop."""
        with self._publish_lock:
            self._loop = asyncio.get_running_loop()

    async def close(self) -> None:
        """Stop accepting scheduled publishes and drain those already accepted."""
        with self._publish_lock:
            self._loop = None
        try:
            async with asyncio.timeout(_PUBLISH_DRAIN_TIMEOUT_SECONDS):
                await self.flush()
        finally:
            with self._publish_lock:
                self._pending_events.clear()
            publisher = self._publisher_task
            self._publisher_task = None
            if publisher is not None and not publisher.done():
                publisher.cancel()
                await asyncio.gather(publisher, return_exceptions=True)

    async def reserve_room_slot(self, share_id: str, slot: str, limit: int) -> bool:
        """Reserve capacity across workers when the transport supports shared rooms."""
        return True

    async def release_room_slot(self, share_id: str, slot: str) -> None:
        """Release capacity reserved for the given connection."""

    async def room_session_key(self) -> bytes | None:
        """Return the optional session signing key shared by all workers."""
        return None

    @abstractmethod
    async def publish(self, channel: str, event: dict[str, Any]) -> None:
        """Publish an event to peer workers on *channel*."""

    def publish_soon(self, channel: str, event: dict[str, Any]) -> asyncio.Task[None] | None:
        """Queue a publish in arrival order, including calls from worker threads."""
        if not self.is_shared:
            return None
        try:
            running_loop = asyncio.get_running_loop()
        except RuntimeError:
            running_loop = None
        with self._publish_lock:
            loop = self._loop
            if loop is None:
                return None
            self._pending_events.append((channel, event))
            if running_loop is not loop:
                loop.call_soon_threadsafe(self._schedule_publisher)
                return None
        return self._schedule_publisher()

    def _schedule_publisher(self) -> asyncio.Task[None] | None:
        if self._publisher_task is not None and not self._publisher_task.done():
            return self._publisher_task
        with self._publish_lock:
            if not self._pending_events:
                return None
        self._publisher_task = asyncio.create_task(self._publish_pending())
        return self._publisher_task

    async def flush(self) -> None:
        """Wait for all scheduled background publish tasks to complete."""
        while (publisher := self._schedule_publisher()) is not None:
            await asyncio.shield(publisher)

    async def _publish_pending(self) -> None:
        while True:
            with self._publish_lock:
                if not self._pending_events:
                    return
                channel, event = self._pending_events.popleft()
            try:
                await self.publish(channel, event)
            except Exception:
                _LOGGER.exception("Failed to publish realtime event on channel %s", channel)

    async def _dispatch(self, channel: str, payload: dict[str, Any]) -> None:
        for handler in tuple(self._subscribers.get(channel, ())):
            try:
                result = handler(payload)
                if isawaitable(result):
                    await result
            except asyncio.CancelledError:
                raise
            except Exception:
                _LOGGER.exception("Realtime broker handler failed on channel %s", channel)


class InMemoryRealtimeBroker(RealtimeBroker):
    """Single-worker default broker with zero external dependencies."""

    async def publish(self, channel: str, event: dict[str, Any]) -> None:
        # Single-worker mode delivers everything directly in-process.
        return None


class RedisRealtimeBroker(RealtimeBroker):
    """Redis pub/sub broker that fans out room and P2P signaling events across workers."""

    is_shared: bool = True

    def __init__(
        self,
        *,
        redis_url: str | None = None,
        channel_prefix: str = _DEFAULT_PREFIX,
        worker_id: str | None = None,
        redis_client: Any = None,
        channels: tuple[str, ...] = (ROOM_CHANNEL, P2P_CHANNEL),
    ):
        super().__init__(worker_id=worker_id)
        self.redis_url = redis_url
        self.channel_prefix = channel_prefix.rstrip(":")
        self._channels = channels
        self._client = redis_client
        self._owns_client = redis_client is None
        self._pubsub: Any = None
        self._listener_task: asyncio.Task[None] | None = None
        self._renewal_task: asyncio.Task[None] | None = None
        self._room_slots: dict[str, dict[str, float]] = {}

    def _full_channel(self, channel: str) -> str:
        return f"{self.channel_prefix}:{channel}"

    def _logical_channel(self, full_channel: str) -> str:
        prefix = f"{self.channel_prefix}:"
        return full_channel[len(prefix):] if full_channel.startswith(prefix) else full_channel

    def _create_redis_client(self) -> Any:
        if not self.redis_url:
            raise RuntimeError("INKOS_REALTIME_REDIS_URL must be set to start RedisRealtimeBroker")
        try:
            import redis.asyncio as aioredis
        except ImportError as exc:
            raise RuntimeError(
                "INKOS_REALTIME_REDIS_URL is configured, but the optional 'redis' package is not installed. "
                "Install it with: pip install 'redis>=5,<8'"
            ) from exc
        return aioredis.from_url(self.redis_url, decode_responses=True, socket_connect_timeout=_REDIS_TIMEOUT_SECONDS)

    async def start(self) -> None:
        if self._listener_task is not None:
            return
        if self._client is None:
            self._client = self._create_redis_client()
        try:
            await self._subscribe()
        except BaseException:
            await self.close()
            raise
        await super().start()
        self._listener_task = asyncio.create_task(self._listen())
        self._renewal_task = asyncio.create_task(self._renew_room_slots())

    async def _subscribe(self) -> None:
        self._pubsub = self._client.pubsub()
        full_channels = [self._full_channel(channel) for channel in self._channels]
        async with asyncio.timeout(_REDIS_TIMEOUT_SECONDS):
            await self._pubsub.subscribe(*full_channels)
            # redis-py sends SUBSCRIBE first and reports server errors when reading the reply.
            get_message = getattr(self._pubsub, "get_message", None)
            if get_message is not None:
                for _ in full_channels:
                    reply = await get_message(timeout=None)
                    if reply is None or reply.get("type") != "subscribe":
                        raise RuntimeError("Realtime Redis did not confirm the subscriptions")

    async def close(self) -> None:
        try:
            await super().close()
        except TimeoutError:
            _LOGGER.warning("Timed out flushing pending realtime events during shutdown")
        finally:
            tasks = [task for task in (self._listener_task, self._renewal_task) if task is not None]
            self._listener_task = self._renewal_task = None
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            room_slots, self._room_slots = self._room_slots, {}
            await asyncio.gather(*(self._release_room_slots(share_id, *slots) for share_id, slots in room_slots.items()))
            await self._close_pubsub()
            if self._owns_client:
                client, self._client = self._client, None
                await self._close_redis_resource(client)

    async def _close_pubsub(self) -> None:
        await self._close_redis_resource(self._pubsub)
        self._pubsub = None

    async def _close_redis_resource(self, resource: Any) -> None:
        close = getattr(resource, "aclose", None) or getattr(resource, "close", None)
        if close is not None:
            try:
                result = close()
                if isawaitable(result):
                    async with asyncio.timeout(_REDIS_TIMEOUT_SECONDS):
                        await result
            except Exception:
                _LOGGER.exception("Failed to close realtime Redis resource")

    def _room_slots_key(self, share_id: str) -> str:
        return f"{self.channel_prefix}:room:{share_id}:slots"

    async def room_session_key(self) -> bytes | None:
        name = f"{self.channel_prefix}:room:session-key"
        async with asyncio.timeout(_REDIS_TIMEOUT_SECONDS):
            value = await self._client.get(name)
            if value is None:
                await self._client.set(name, token_hex(32), nx=True)
                value = await self._client.get(name)
        try:
            if isinstance(value, bytes):
                value = value.decode("ascii")
            key = bytes.fromhex(value) if isinstance(value, str) else b""
        except ValueError:
            key = b""
        if len(key) != 32:
            raise RuntimeError("Invalid realtime Redis room session key")
        return key

    async def reserve_room_slot(self, share_id: str, slot: str, limit: int) -> bool:
        requested = monotonic()
        async with asyncio.timeout(_REDIS_TIMEOUT_SECONDS):
            reserved = await self._client.eval(
                _RESERVE_ROOM_SLOT, 1, self._room_slots_key(share_id), slot, limit, _ROOM_SLOT_TTL_MS,
            )
        if reserved == 2:
            raise RoomClientIdInUse
        if reserved:
            self._room_slots.setdefault(share_id, {})[slot] = requested
        return bool(reserved)

    async def release_room_slot(self, share_id: str, slot: str) -> None:
        slots = self._room_slots.get(share_id)
        if slots is not None:
            slots.pop(slot, None)
            if not slots:
                self._room_slots.pop(share_id)
        await self._release_room_slots(share_id, slot)

    async def _release_room_slots(self, share_id: str, *slots: str) -> None:
        if self._client is not None:
            try:
                async with asyncio.timeout(_REDIS_TIMEOUT_SECONDS):
                    await self._client.zrem(self._room_slots_key(share_id), *slots)
            except Exception:
                _LOGGER.exception("Failed to release realtime room slots for %s", share_id)

    async def _renew_room_slots(self) -> None:
        while True:
            await asyncio.sleep(_ROOM_SLOT_RENEW_SECONDS)
            await asyncio.gather(*(
                self._renew_room_slots_for_share(share_id, *slots)
                for share_id, slots in self._room_slots.items()
            ))

    async def _renew_room_slots_for_share(self, share_id: str, *slots: str) -> None:
        requested = monotonic()
        try:
            async with asyncio.timeout(_REDIS_TIMEOUT_SECONDS):
                result = await self._client.eval(
                    _RENEW_ROOM_SLOTS, 1, self._room_slots_key(share_id), _ROOM_SLOT_TTL_MS, *slots,
                )
            lost = {slot.decode() if isinstance(slot, bytes) else slot for slot in result}
        except Exception:
            _LOGGER.exception("Failed to renew realtime room slots for %s", share_id)
            # Stop serving an unconfirmed connection before its lease can expire in Redis.
            deadline = requested - _ROOM_SLOT_TTL_MS / 2000
            active = self._room_slots.get(share_id, {})
            lost = {slot for slot in slots if active.get(slot, float("inf")) <= deadline}
        else:
            active = self._room_slots.get(share_id, {})
            for slot in slots:
                if slot in active and slot not in lost:
                    active[slot] = requested
        for slot in lost:
            active = self._room_slots.get(share_id)
            if active is not None and slot in active:
                del active[slot]
                if not active:
                    self._room_slots.pop(share_id)
                await self._dispatch(ROOM_CHANNEL, {"kind": "room_slot_lost", "shareId": share_id, "slot": slot})

    async def publish(self, channel: str, event: dict[str, Any]) -> None:
        if self._client is None:
            return
        envelope = json.dumps(
            {"origin": self.worker_id, "payload": event},
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        )
        async with asyncio.timeout(_REDIS_TIMEOUT_SECONDS):
            await self._client.publish(self._full_channel(channel), envelope)

    async def _listen(self) -> None:
        while True:
            try:
                if self._pubsub is None:
                    await self._subscribe()
                async for raw in self._pubsub.listen():
                    await self._receive(raw)
            except Exception:
                _LOGGER.exception("Realtime Redis pub/sub disconnected")
            await self._close_pubsub()
            await asyncio.sleep(1)

    async def _receive(self, raw: Any) -> None:
        if not isinstance(raw, dict) or raw.get("type") != "message":
            return
        channel = raw.get("channel")
        data = raw.get("data")
        if isinstance(channel, bytes):
            channel = channel.decode("utf-8", errors="replace")
        if isinstance(data, bytes):
            data = data.decode("utf-8", errors="replace")
        if not isinstance(channel, str) or not isinstance(data, str):
            return
        try:
            envelope = json.loads(data)
        except ValueError:
            _LOGGER.warning("Ignoring malformed realtime broker payload on channel %s", channel)
            return
        if isinstance(envelope, dict) and envelope.get("origin") != self.worker_id:
            payload = envelope.get("payload")
            if isinstance(payload, dict):
                await self._dispatch(self._logical_channel(channel), payload)


def build_realtime_broker_from_env() -> RealtimeBroker:
    """Create the configured realtime broker (Redis if INKOS_REALTIME_REDIS_URL is set, else in-memory)."""
    url = realtime_redis_url()
    if url:
        prefix = os.environ.get("INKOS_REALTIME_REDIS_PREFIX", "").strip().rstrip(":") or _DEFAULT_PREFIX
        return RedisRealtimeBroker(redis_url=url, channel_prefix=prefix)
    return InMemoryRealtimeBroker()
