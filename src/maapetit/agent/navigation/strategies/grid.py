"""单步 2D 蛇形网格遍历策略（`NavStrategy` Protocol 实现，不独占 `while` 循环）。

适用于农田浇水/播种/收获、矿石/杂草片区清扫等 2D 规则网格作业场景：
- 偶数行自西向东（`col: 0 -> cols-1`），奇数行自东向西（`col: cols-1 -> 0`），减少折返空跑；
- 抵达单元格时推进索引并返回 `pause(reason="cell_reached:r,c")` 供外部 `action` 执行交互动作；
- 支持 `advance_cell()`、`skip_blocked_cell()` 与 `sync_pose(x, y)` / 可选 `OdometryTracker`。
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any

from ..models import MotionState, NavDecision, OdometryTracker


@dataclass(frozen=True)
class GridSweepConfig:
    """2D 蛇形网格尺寸、步距与到达半径配置（正北俯视坐标系）。"""

    rows: int = 3
    cols: int = 3
    step_x: float = 24.0
    step_y: float = 24.0
    origin: tuple[float, float] = (0.0, 0.0)
    arrival_radius: float = 6.0
    max_stall_skip: int = 0
    enable_sprint: bool = False


def build_serpentine_cells(rows: int, cols: int) -> list[tuple[int, int]]:
    """生成 `(row, col)` 蛇形遍历顺序（偶数行正序、奇数行逆序）。"""
    r_cnt = max(0, int(rows))
    c_cnt = max(0, int(cols))
    out: list[tuple[int, int]] = []
    for r in range(r_cnt):
        col_iter = range(c_cnt) if (r % 2 == 0) else range(c_cnt - 1, -1, -1)
        for c in col_iter:
            out.append((r, c))
    return out


class GridSweepStrategy:
    """单步 2D 蛇形网格步进策略，输出 `move` / `pause` / `arrived`。"""

    def __init__(
        self,
        config: GridSweepConfig | None = None,
        *,
        odometry: OdometryTracker | None = None,
        initial_pos: tuple[float, float] | None = None,
    ) -> None:
        self.config: GridSweepConfig = GridSweepConfig() if config is None else config
        self.odometry = odometry
        self._initial_pos = (
            (float(initial_pos[0]), float(initial_pos[1]))
            if initial_pos is not None
            else (float(self.config.origin[0]), float(self.config.origin[1]))
        )
        self.cells: list[tuple[int, int]] = build_serpentine_cells(self.config.rows, self.config.cols)
        self.index: int = 0
        self.visited: list[tuple[int, int]] = []
        self.skipped: list[tuple[int, int]] = []
        self.pos_xy: tuple[float, float] = self._initial_pos
        self._last_now: float | None = None
        self._cell_stall_streak: int = 0

    @property
    def done(self) -> bool:
        return self.index >= len(self.cells)

    def current_cell(self) -> tuple[int, int] | None:
        if self.index >= len(self.cells):
            return None
        return self.cells[self.index]

    def cell_xy(self, row: int, col: int) -> tuple[float, float]:
        ox, oy = float(self.config.origin[0]), float(self.config.origin[1])
        return (ox + float(col) * float(self.config.step_x), oy + float(row) * float(self.config.step_y))

    def current_target_xy(self) -> tuple[float, float] | None:
        cell = self.current_cell()
        return None if cell is None else self.cell_xy(cell[0], cell[1])

    def sync_pose(self, x: float, y: float) -> None:
        """用外部定位或校准值更新当前 2D 坐标。"""
        self.pos_xy = (float(x), float(y))
        if self.odometry is not None:
            set_pose_fn = getattr(self.odometry, "set_pose", None)
            if callable(set_pose_fn):
                set_pose_fn(float(x), float(y), clear_drift=True)

    def advance_cell(self) -> bool:
        """将当前格标记为已访问并推进至下一格，若仍有后续格返回 `True`。"""
        if self.index >= len(self.cells):
            return False
        self.visited.append(self.cells[self.index])
        self.index += 1
        self._cell_stall_streak = 0
        return self.index < len(self.cells)

    def skip_blocked_cell(self) -> bool:
        """跳过当前被障碍阻塞的单元格并推进至下一格，若仍有后续格返回 `True`。"""
        if self.index >= len(self.cells):
            return False
        self.skipped.append(self.cells[self.index])
        self.index += 1
        self._cell_stall_streak = 0
        return self.index < len(self.cells)

    def reset(self) -> None:
        self.cells = build_serpentine_cells(self.config.rows, self.config.cols)
        self.index = 0
        self.visited = []
        self.skipped = []
        self.pos_xy = self._initial_pos
        self._last_now = None
        self._cell_stall_streak = 0
        if self.odometry is not None:
            self.odometry.reset()

    def step(self, frame: Any, now: float) -> NavDecision:
        """单步推进 2D 里程计并给出朝向当前蛇形格的 `move` / `pause` / `arrived` 决策。"""
        now_f = float(now)
        dt = 0.0 if self._last_now is None else max(0.0, now_f - self._last_now)
        self._last_now = now_f

        cell = self.current_cell()
        if cell is None:
            return NavDecision(kind="arrived", reason="sweep_complete")

        motion = (
            self.odometry.step(frame, dt, sprinting=self.config.enable_sprint)
            if (self.odometry is not None and frame is not None)
            else MotionState()
        )
        if motion.dx != 0.0 or motion.dy != 0.0:
            self.pos_xy = (self.pos_xy[0] + float(motion.dx), self.pos_xy[1] + float(motion.dy))

        tx, ty = self.cell_xy(cell[0], cell[1])
        dx = tx - self.pos_xy[0]
        dy = ty - self.pos_xy[1]
        dist = float(math.hypot(dx, dy))

        if dist <= float(self.config.arrival_radius):
            has_next = self.advance_cell()
            if not has_next:
                return NavDecision(kind="arrived", reason=f"sweep_complete:{cell[0]},{cell[1]}")
            # 抵达单格先暂停一拍，让外层 action 执行浇水/采摘/互动后再走向下一格。
            return NavDecision(kind="pause", reason=f"cell_reached:{cell[0]},{cell[1]}")

        if motion.stalled:
            self._cell_stall_streak += 1
            if self.config.max_stall_skip > 0 and self._cell_stall_streak >= int(self.config.max_stall_skip):
                has_next = self.skip_blocked_cell()
                if not has_next:
                    return NavDecision(kind="arrived", reason=f"sweep_complete_skip:{cell[0]},{cell[1]}")
                return NavDecision(kind="pause", reason=f"cell_skipped:{cell[0]},{cell[1]}")
        else:
            self._cell_stall_streak = 0

        # 正北俯视坐标系：+x 向东（右 +strafe），+y 向南（下 -fwd）。
        strafe = float(max(-1.0, min(1.0, dx / max(1e-6, dist))))
        fwd = float(max(-1.0, min(1.0, -dy / max(1e-6, dist))))
        return NavDecision(
            kind="move",
            fwd=fwd,
            strafe=strafe,
            want_sprint=bool(self.config.enable_sprint and not motion.stalled),
            reason=f"goto_cell:{cell[0]},{cell[1]}",
        )


__all__ = ["GridSweepConfig", "GridSweepStrategy", "build_serpentine_cells"]
