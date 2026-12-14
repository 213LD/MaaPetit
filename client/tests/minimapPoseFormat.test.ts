import { describe, expect, it } from 'vitest';
import { formatMinimapPoseDisplay } from '@/windows/minimapPoseFormat';
import { DEFAULT_MINIMAP_SETTINGS, type MinimapPose } from '@/windows/minimapTypes';
import type { ProjectInterface, SelectedTask } from '@/types/interface';
import { initializeAllOptionValues } from '@/stores/helpers';
import { generateTaskPipelineOverride } from '@/utils/pipelineOverride';

const basePose: MinimapPose = {
  x: 128.5,
  y: 256.25,
  yaw_deg: 45,
  sigma_xy: 3.2,
  sigma_yaw: 5.0,
  confidence: 0.92,
  source: 'map_anchor',
};

describe('formatMinimapPoseDisplay', () => {
  it('formats full XYZ coordinates, tier badge, and diagnostic tooltip', () => {
    const res = formatMinimapPoseDisplay({
      ...basePose,
      z: 0.64,
      z_source: 'navmesh',
      world_xyz: [12.34, -4.52, 0.64],
      grid_cell: [42, 19],
      world_grid_xy: [108, -23],
      elevation_tier: 2,
      calibration_mode: 'axis_intersection',
    });

    expect(res).not.toBeNull();
    expect(res?.text).toBe('X 12.3  Y -4.5  Z 0.6');
    expect(res?.tierBadge).toBe('T2');
    expect(res?.tooltip).toContain('Grid: (42, 19)');
    expect(res?.tooltip).toContain('World grid: (108, -23)');
    expect(res?.tooltip).toContain('Tier: 2');
    expect(res?.tooltip).toContain('Z source: NavMesh');
    expect(res?.tooltip).toContain('Calibration: Two-line intersection');
  });

  it('handles null elevation, fallback pose.z, and avoids negative zero', () => {
    const noZ = formatMinimapPoseDisplay({
      ...basePose,
      world_xyz: [-0.02, 8.04, null],
      z: null,
      z_source: 'none',
    });
    expect(noZ?.text).toBe('X 0.0  Y 8.0  Z --');
    expect(noZ?.tierBadge).toBeNull();
    expect(noZ?.tooltip).toContain('Z source: Unknown');

    const fallbackZ = formatMinimapPoseDisplay({
      ...basePose,
      world_xyz: [3.2, -1.7, null],
      z: 1.26,
      z_source: 'inferred_tier',
      calibration_mode: 'custom_provider',
    });
    expect(fallbackZ?.text).toBe('X 3.2  Y -1.7  Z 1.3');
    expect(fallbackZ?.tooltip).toContain('Z source: Inferred tier');
    expect(fallbackZ?.tooltip).toContain('Calibration: custom_provider');
  });

  it('returns null for legacy snapshots without valid world_xyz', () => {
    expect(formatMinimapPoseDisplay(null)).toBeNull();
    expect(formatMinimapPoseDisplay(undefined)).toBeNull();
    expect(formatMinimapPoseDisplay(basePose)).toBeNull();
    expect(formatMinimapPoseDisplay({ ...basePose, world_xyz: null })).toBeNull();
    expect(
      formatMinimapPoseDisplay({ ...basePose, world_xyz: [Number.NaN, 1.0, 0.0] }),
    ).toBeNull();
  });
});

describe('PlayerPositionCalibration global_option override compatibility', () => {
  const pi: ProjectInterface = {
    interface_version: 2,
    name: 'MaaPetit',
    controller: [{ name: 'Win32', type: 'Win32' }],
    resource: [{ name: 'Default', path: ['./resource'] }],
    global_option: ['PlayerPositionCalibration'],
    option: {
      PlayerPositionCalibration: {
        type: 'select',
        default_case: 'ImageRecognition',
        cases: [
          {
            name: 'ImageRecognition',
            pipeline_override: {
              MaaPetit_PlayerPositionCalibration: {
                custom_action_param: { mode: 'image_recognition' },
              },
            },
          },
          {
            name: 'AxisIntersection',
            pipeline_override: {
              MaaPetit_PlayerPositionCalibration: {
                custom_action_param: { mode: 'axis_intersection' },
              },
            },
          },
        ],
      },
    },
    task: [{ name: 'minimap_goto', entry: 'MaaPetit_MinimapGoto' }],
  };

  const task: SelectedTask = {
    id: 't1',
    taskName: 'minimap_goto',
    enabled: true,
    expanded: false,
    optionValues: {},
  };

  it('initializes default ImageRecognition and emits selected AxisIntersection override', () => {
    const initialized = initializeAllOptionValues(pi.global_option ?? [], pi.option ?? {}, {});
    expect(initialized.PlayerPositionCalibration).toEqual({
      type: 'select',
      caseName: 'ImageRecognition',
    });

    const defaultOverride = JSON.parse(
      generateTaskPipelineOverride(task, pi, 'Win32', 'Default', initialized),
    ) as Array<Record<string, unknown>>;
    expect(defaultOverride).toContainEqual({
      MaaPetit_PlayerPositionCalibration: {
        custom_action_param: { mode: 'image_recognition' },
      },
    });

    const axisOverride = JSON.parse(
      generateTaskPipelineOverride(task, pi, 'Win32', 'Default', {
        PlayerPositionCalibration: { type: 'select', caseName: 'AxisIntersection' },
      }),
    ) as Array<Record<string, unknown>>;
    expect(axisOverride).toContainEqual({
      MaaPetit_PlayerPositionCalibration: {
        custom_action_param: { mode: 'axis_intersection' },
      },
    });
  });

  it('enables capture protection by default in overlay minimap settings', () => {
    expect(DEFAULT_MINIMAP_SETTINGS.windowMode).toBe('overlay');
    expect(DEFAULT_MINIMAP_SETTINGS.allowCapture).toBe(false);
  });
});
