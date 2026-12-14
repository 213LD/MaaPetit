"""Screenshot-based navigation, independent of daily-task selection."""
from __future__ import annotations

from importlib import import_module
from typing import TYPE_CHECKING, Any

# 仅急切导出零 OpenCV / numpy 依赖的核心异常、数据契约与 Protocol；重依赖定位/校准符号按需惰性导出。
from .models import (
    CoordinateMapper,
    ElevationProvider,
    GameWindowClosed,
    MINIMAP_CENTER,
    MINIMAP_POSITION_SCORE,
    MINIMAP_RADIUS,
    MapLocator,
    MapPose,
    MapSession,
    MapSpec,
    MotionDriver,
    MotionState,
    NavDecision,
    NavStrategy,
    NavigationError,
    NavigationStuckError,
    OdometryTracker,
    PlayerPosition3D,
    PlayerPositionCalibrator,
    PlayerPositionQueryService,
    Point,
    Route,
    TerrainMask,
    TerrainProvider,
    load_route,
    maps,
    parse_route,
)

if TYPE_CHECKING:
    from .axis_intersection_calibrator import (
        AxisIntersectionCalibrator,
        AxisSlideResult,
        ChunkFrameMeasurement,
        estimate_map_translation_no_grid,
        measure_chunk_period_from_frame,
        slide_to_map_edge,
        solve_intersection_cell,
    )
    from .coordinates import IslandCoordinateMapper, IslandElevationProvider
    from .positioning import (
        ImageRecognitionCalibrator,
        POSITION_CALIBRATION_NODE,
        POSITION_CALIBRATION_OPTION,
        PositionCalibrationMode,
        PositioningService,
        get_position_calibrator,
        list_position_calibrators,
        query_player_position,
        register_position_calibrator,
        resolve_position_calibration_mode,
        unregister_position_calibrator,
    )

_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    "IslandCoordinateMapper": (".coordinates", "IslandCoordinateMapper"),
    "IslandElevationProvider": (".coordinates", "IslandElevationProvider"),
    "AxisIntersectionCalibrator": (".axis_intersection_calibrator", "AxisIntersectionCalibrator"),
    "AxisSlideResult": (".axis_intersection_calibrator", "AxisSlideResult"),
    "ChunkFrameMeasurement": (".axis_intersection_calibrator", "ChunkFrameMeasurement"),
    "estimate_map_translation_no_grid": (".axis_intersection_calibrator", "estimate_map_translation_no_grid"),
    "measure_chunk_period_from_frame": (".axis_intersection_calibrator", "measure_chunk_period_from_frame"),
    "slide_to_map_edge": (".axis_intersection_calibrator", "slide_to_map_edge"),
    "solve_intersection_cell": (".axis_intersection_calibrator", "solve_intersection_cell"),
    "ImageRecognitionCalibrator": (".positioning", "ImageRecognitionCalibrator"),
    "POSITION_CALIBRATION_NODE": (".positioning", "POSITION_CALIBRATION_NODE"),
    "POSITION_CALIBRATION_OPTION": (".positioning", "POSITION_CALIBRATION_OPTION"),
    "PositionCalibrationMode": (".positioning", "PositionCalibrationMode"),
    "PositioningService": (".positioning", "PositioningService"),
    "get_position_calibrator": (".positioning", "get_position_calibrator"),
    "list_position_calibrators": (".positioning", "list_position_calibrators"),
    "query_player_position": (".positioning", "query_player_position"),
    "register_position_calibrator": (".positioning", "register_position_calibrator"),
    "resolve_position_calibration_mode": (".positioning", "resolve_position_calibration_mode"),
    "unregister_position_calibrator": (".positioning", "unregister_position_calibrator"),
}


def __getattr__(name: str) -> Any:
    target = _LAZY_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    mod_name, attr_name = target
    value = getattr(import_module(mod_name, __name__), attr_name)
    globals()[name] = value
    return value


__all__ = [
    "AxisIntersectionCalibrator",
    "AxisSlideResult",
    "ChunkFrameMeasurement",
    "CoordinateMapper",
    "ElevationProvider",
    "GameWindowClosed",
    "ImageRecognitionCalibrator",
    "IslandCoordinateMapper",
    "IslandElevationProvider",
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
    "POSITION_CALIBRATION_NODE",
    "POSITION_CALIBRATION_OPTION",
    "PlayerPosition3D",
    "PlayerPositionCalibrator",
    "PlayerPositionQueryService",
    "Point",
    "PositionCalibrationMode",
    "PositioningService",
    "Route",
    "TerrainMask",
    "TerrainProvider",
    "estimate_map_translation_no_grid",
    "get_position_calibrator",
    "list_position_calibrators",
    "load_route",
    "maps",
    "measure_chunk_period_from_frame",
    "parse_route",
    "query_player_position",
    "register_position_calibrator",
    "resolve_position_calibration_mode",
    "slide_to_map_edge",
    "solve_intersection_cell",
    "unregister_position_calibrator",
]
