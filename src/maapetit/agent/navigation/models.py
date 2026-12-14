"""统一寻路模块核心异常、上游兼容路线模型、不可变数据契约与 Protocol 接口。

本文件严格保持零 OpenCV / numpy 运行时导入，确保轻量调用方、
类型检查及测试在不触发重视觉依赖的前提下即可引用公共契约。
"""
from __future__ import annotations

from contextlib import AbstractContextManager
from dataclasses import dataclass, field
import json
from pathlib import Path
from typing import Any, Literal, Protocol, runtime_checkable


# --- 公共异常 ---


class NavigationError(ValueError):
    pass


class GameWindowClosed(NavigationError):
    """The controller's game window no longer exists."""


class NavigationStuckError(NavigationError):
    """Movement made no progress for the route's stuck timeout."""


# --- 上游 v0.1.18 路线与小地图契约（保留向后兼容） ---


MINIMAP_POSITION_SCORE = .55
# Coordinates use pixel edges, shared by native sampling and reference crops.
# Paired player-centered maps place the minimap arrow pivot at (181, 124) in 1080p.
MINIMAP_CENTER = (181/1.5, 124/1.5)
MINIMAP_RADIUS = 100/1.5


@dataclass(frozen=True)
class MapSpec:
    id: str
    title: str
    image: Path
    scale: float
    width: int
    height: int
    bigmap_scale: float = 0.465
    center: tuple[float, float] = MINIMAP_CENTER
    radius: float = MINIMAP_RADIUS
    position_score_floor: float | None = MINIMAP_POSITION_SCORE
    transit_radius_scale: float = 1.0
    heading_tolerance_far: float = 5.0
    heading_tolerance_near: float = 3.0
    heading_position_slack: float = 0.1
    transit_pass_radius_scale: float = 1.0


def maps(resource: Path) -> dict[str, MapSpec]:
    catalog = resource / "navigation" / "maps.json"
    try:
        items = json.loads(catalog.read_text(encoding="utf-8"))["maps"]
        return {
            item["id"]: MapSpec(
                item["id"], item["title"], catalog.parent / item["image"],
                float(item["scale_720"]), int(item["width"]), int(item["height"]),
                float(item.get("bigmap_scale_720", 0.465)),
                position_score_floor=(float(item.get("position_score_floor", MINIMAP_POSITION_SCORE))
                                      if item.get("position_score_floor", MINIMAP_POSITION_SCORE) is not None else None),
                transit_radius_scale=float(item.get("transit_radius_scale", 1.0)),
                heading_tolerance_far=float(item.get("heading_tolerance_far", 5.0)),
                heading_tolerance_near=float(item.get("heading_tolerance_near", 3.0)),
                heading_position_slack=float(item.get("heading_position_slack", 0.1)),
                transit_pass_radius_scale=float(item.get("transit_pass_radius_scale",
                                                        item.get("transit_radius_scale", 1.0))),
            ) for item in items
        }
    except (OSError, KeyError, TypeError, ValueError) as error:
        raise NavigationError("地图配置无法读取。") from error


@dataclass(frozen=True)
class Point:
    x: float
    y: float
    radius: float = 3
    jump: bool = False
    action: str = ""
    params: dict[str, Any] | None = None


@dataclass(frozen=True)
class Route:
    id: str
    map_id: str
    points: tuple[Point, ...]
    start_radius: float
    timeout: float
    capacity: int | None
    document: dict[str, Any]


def parse_route(value: dict[str, Any], name: str | None = None) -> Route:
    if value.get("schema_version") not in (2, 3):
        raise NavigationError("路线格式不支持。")
    points = tuple(
        Point(float(point["x"]), float(point["y"]), float(point.get("radius", 3)),
              bool(point.get("jump", False)), point.get("action", ""), point.get("params", {}))
        for point in value["points"]
    )
    if not points:
        raise NavigationError("路线没有途经点。")
    return Route(value["id"], value["map"], points,
                 float(value.get("start_radius", 6)), float(value.get("timeout", 120)),
                 value.get("capacity"), value)


def load_route(resource: Path, name: str) -> Route | None:
    path = resource / "routes" / "daily" / f"{name}.json"
    try:
        return parse_route(json.loads(path.read_text(encoding="utf-8")), name)
    except (OSError, KeyError, TypeError, ValueError):
        return None


# --- 统一寻路数据契约 ---


@dataclass(frozen=True)
class TerrainMask:
    """单帧地形感知结果（由 OpenCV 或轻量 ONNX 后端产出）。"""

    water: Any | None = None  # 严格导航水域掩膜（严禁混入浅青鱼区或冷夜草坪）
    walkable: Any | None = None  # 可行走干沙 / 草地 / 道路掩膜
    obstacle: Any | None = None  # 礁石 / 悬崖 / 树干 / 不可通行障碍掩膜
    pier_hit: bool = False  # 木栈桥 / 坡道 / 遮阳伞命中
    pier_score: float = 0.0
    boulder_wall: bool = False  # 正前方巨石横墙命中
    boulder_ratio: float = 0.0
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class MapPose:
    """统一地图位姿（兼容 1D 南岸 t、2D 全岛全景坐标、航向角 yaw_deg、离屏方向与星海岛降级）。"""

    x: float | None = None  # north_up_pano_px X（或单帧归一化 X）
    y: float | None = None  # north_up_pano_px Y
    t: float | None = None  # 1D 海岸线归一化滩位 [0.0=西, 1.0=东]
    zone: str = ""  # 例如 "south_coast" | "inland" | "star_sea"
    confidence: float = 0.0
    offscreen_dir: Literal["west", "east", "north", "south"] | None = None
    mode: str = ""  # "name" | "arrow" | "translation" | "pano" | "null"
    yaw_deg: float | None = None  # 正北顺时针罗盘航向 [0, 360)


@dataclass(frozen=True)
class MotionState:
    """单步视觉里程计与卡死/乒乓诊断状态。"""

    dx: float = 0.0
    dy: float = 0.0
    speed: float = 0.0
    stalled: bool = False
    hard_stalled: bool = False
    advanced: bool = False
    ping_pong: bool = False


@dataclass(frozen=True)
class NavDecision:
    """策略单步输出（不直接吞掉 action 主 while 循环）。"""

    kind: Literal[
        "move",  # 常规前进 / 平移 / 转向
        "turn_around",  # 海岸尽头或死锁 180° 掉头
        "bypass",  # 触发局部绕障 / 绕木栈桥
        "probe_map",  # 关键时刻建议打开 M 地图校准
        "arrived",  # 抵达目标或完成一趟巡逻
        "pause",  # 临时停步等待（如原地转向/视角恢复）
        "abort",  # 不可恢复，交由 action 决定停机或回退
    ]
    fwd: float = 0.0  # [-1, 1]
    strafe: float = 0.0  # [-1, 1]（左负右正）
    yaw_dx: int = 0
    pitch_dy: int = 0
    want_sprint: bool = False
    want_jump: bool = False
    reason: str = ""


# --- 6 个核心共用 Protocol ---


@runtime_checkable
class MotionDriver(Protocol):
    """输入驱动抽象：可替换 PC ForegroundInput 或未来 ADB MaaTouch 虚拟摇杆。"""

    def move(self, fwd: float, strafe: float) -> None: ...
    def turn(self, dx: int, dy: int = 0) -> None: ...
    def jump(self) -> None: ...
    def set_sprint(self, want: bool, *, frame: Any | None = None, now: float = 0.0) -> None: ...
    def release_all(self) -> None: ...


@runtime_checkable
class TerrainProvider(Protocol):
    """地形感知抽象：默认 OpenCVTerrainProvider，后续可切换 OnnxTerrainProvider。"""

    def analyze(self, frame: Any, *, near_coast_end: bool = False) -> TerrainMask: ...


@runtime_checkable
class MapSession(Protocol):
    """M 地图会话抽象：with session.open(runtime): 进入，`try/finally` 必定安全退图。"""

    def open(self, runtime: Any) -> AbstractContextManager[Any]: ...
    def drag(self, dx: int, dy: int, *, duration_ms: int = 340, post_delay: float = 0.30) -> Any: ...
    def track_target(self, name: str, *, aliases: tuple[str, ...] = ()) -> bool: ...


@runtime_checkable
class MapLocator(Protocol):
    """地图定位抽象：统一 1D 南岸、2D 全岛全景、边缘 ◀ 指示与星海岛 NullLocator。"""

    def locate(self, frame: Any, *, runtime: Any | None = None) -> MapPose: ...


@runtime_checkable
class OdometryTracker(Protocol):
    """视觉里程计与卡死判定抽象。"""

    def step(self, frame: Any, dt: float, *, sprinting: bool = False) -> MotionState: ...
    def reset(self) -> None: ...


@runtime_checkable
class NavStrategy(Protocol):
    """上层走位策略统一由 action 主循环逐帧驱动，不独占 while 循环。"""

    def step(self, frame: Any, now: float) -> NavDecision: ...
    def reset(self) -> None: ...


__all__ = [
    "GameWindowClosed",
    "MINIMAP_CENTER",
    "MINIMAP_POSITION_SCORE",
    "MINIMAP_RADIUS",
    "MapLocator",
    "MapPose",
    "MapSession",
    "MapSpec",
    "MotionDriver",
    "MotionState",
    "NavDecision",
    "NavStrategy",
    "NavigationError",
    "NavigationStuckError",
    "OdometryTracker",
    "Point",
    "Route",
    "TerrainMask",
    "TerrainProvider",
    "load_route",
    "maps",
    "parse_route",
]
