from unittest.mock import Mock, patch

import pytest

from maapetit.agent.action import tree_chopping as tc
from maapetit.agent.action.tree_chopping_blind import BlindLayout, Step, run_blind_tree_route


@pytest.mark.parametrize('side,sign', [('right', 1), ('left', -1)])
def test_diagram_and_mirror(side, sign):
    x = y = 0
    trees = []
    facing = None
    for kind, direction, ms in BlindLayout(side=side, across=5).route():
        if kind == 'turn':
            assert ms == 20
            facing = direction
        elif kind == 'walk':
            assert ms > 0 and ms % 240 == 0 and direction == facing
            cells = ms // 240
            x += cells * ((direction == 'right') - (direction == 'left'))
            y += cells * ((direction == 'forward') - (direction == 'backward'))
            if direction in ('right', 'left'):
                assert y in (0, 9)
        else:
            assert ms == 20
            facing = None
            trees.append((x + (1 if direction == 'east' else -1), y))
    assert trees == [(a * sign, b) for a in (1, 3, 6, 8)
                     for b in ((1, 3, 5, 7) if a in (1, 6) else (7, 5, 3, 1))]
    assert (x, y) == (9 * sign, 1)


def test_single_tree_and_validation():
    layout = BlindLayout.parse({'rows': '1', 'columns': 1, 'turn_ms': 25})
    assert list(layout.route()) == [Step('turn', 'forward', 25), Step('walk', 'forward', 240),
                                   Step('chop', 'east', 25)]
    for params in [{'side': 'north'}, {'spacing': -1}, {'spacing': 20}, {'rows': -1}, {'pickup_ms': 199}]:
        with pytest.raises(ValueError):
            BlindLayout.parse(params)


def test_blind_chop_and_stop():
    rt = Mock(stopped=False)
    rt.display_profile = tc.Runtime.display_profile
    with patch.object(tc, 'ensure_axe_equipped', return_value=True), patch.object(tc, '_ensure_walk_mode'), \
            patch.object(tc, '_hold_binding_timed') as pulse, patch.object(tc, '_has_vitality_exhausted_toast', return_value=False), \
            patch.object(tc, '_execute_chop_and_pickup', side_effect=[('ok', 0, 'east'), ('no_stamina', 0, 'west')]) as chop:
        assert run_blind_tree_route(rt, BlindLayout(rows=1, columns=3, chop_hold_s=3.2))
        assert [c.kwargs['forced_tree_dir'] for c in chop.call_args_list] == ['east', 'west']
        assert chop.call_args.kwargs['face_seconds'] == 0.02
        assert chop.call_args.kwargs['face_wait_s'] == 0.5
        assert chop.call_args.kwargs['chop_hold_s'] == 3.2
        assert pulse.call_args.args[1:] == ('backward', 0.02)
        assert rt.hold_key.call_args.args == ('backward', 0.48)
        rt._foreground_input.return_value.release.assert_called_once()


@pytest.mark.parametrize('gap', [0, 1, 2, 3, 19])
def test_spacing_counts_empty_tiles_only(gap):
    layout = BlindLayout.parse({'rows': 2, 'columns': 1, 'spacing': str(gap)})
    route = list(layout.route())
    first, last = [i for i, step in enumerate(route) if step.kind == 'chop']
    assert sum(step.kind == 'walk' for step in route[:first]) == 1
    assert [step for step in route[first + 1:last] if step.kind == 'walk'] == [
        Step('walk', 'forward', 240 * (gap + 1))
    ]


@pytest.mark.parametrize('side', ['left', 'right'])
def test_crossings_turn_then_hold_once(side):
    layout = BlindLayout(rows=1, columns=3, side=side, across=5, bridge=4,
                         turn_ms=20, side_ms=280, up_ms=270, down_ms=290)
    steps = list(layout.route())
    chops = [i for i, step in enumerate(steps) if step.kind == 'chop']
    assert len(chops) == 3
    for i, (lane, cell, crossing, next_lane, next_cell) in enumerate([
        ('forward', 540, 1120, 'backward', 580), ('backward', 290, 840, 'forward', 270),
    ]):
        assert steps[chops[i] + 1:chops[i + 1]] == [
            Step('turn', lane, 20), Step('walk', lane, cell),
            Step('turn', side, 20), Step('walk', side, crossing),
            Step('turn', next_lane, 20), Step('walk', next_lane, next_cell),
        ]
    assert chops[-1] == len(steps) - 1


def test_stop_between_turn_and_walk():
    rt = Mock(stopped=False, display_profile=tc.Runtime.display_profile)
    with patch.object(tc, 'ensure_axe_equipped', return_value=True), patch.object(tc, '_ensure_walk_mode'), \
            patch.object(tc, '_hold_binding_timed', side_effect=lambda *_: setattr(rt, 'stopped', True)):
        assert not run_blind_tree_route(rt, BlindLayout())
    rt.hold_key.assert_not_called()
    rt._foreground_input.return_value.release.assert_called_once()


def test_top_clearance_uses_directional_speed_and_ignores_legacy_settings():
    layout = BlindLayout.parse({'up_ms': 240, 'down_ms': 230, 'side_ms': 240, 'across': 5,
                                'top_entry_extra_ms': 200, 'third_up_extra_ms': 20})
    steps = list(layout.route())
    def walks(direction):
        return [s.ms for s in steps if s.kind == 'walk' and s.direction == direction]
    assert walks('right') == [960, 240, 960]
    assert walks('forward') == [240, 480, 480, 480, 480] * 2
    assert walks('backward') == [460, 460, 460, 460, 230, 460, 460, 460, 460]
    assert steps[-1].kind == 'chop'


def test_retired_entry_options_cannot_change_the_route():
    expected = list(BlindLayout().route())
    for mode in ('hold', 'top_taps', 'both_taps'):
        saved = {'entry_mode': mode, 'entry_tap_ms': 50, 'entry_gap_ms': 45}
        assert list(BlindLayout.parse(saved).route()) == expected


def test_blind_wait_limits():
    for bad in [{'face_wait_ms': -1}, {'pickup_wait_ms': 5001}]:
        with pytest.raises(ValueError):
            BlindLayout.parse(bad)


def test_blind_waits_after_facing_before_swing():
    rt = Mock(stopped=False)
    vision = Mock(axe_action_ready=False)
    layout = BlindLayout.parse({})
    events = []
    rt.sleep.side_effect = lambda seconds: events.append(('wait', seconds))

    def swing(*args, **kwargs):
        events.append(('swing', kwargs['reface_wait_s']))
        return 'stopped', 0

    with (patch.object(tc, '_ensure_stamina', return_value=(True, 0, None)),
          patch.object(tc, '_hold_binding_timed', side_effect=lambda _, key, secs: events.append((key, secs))),
          patch.object(tc, '_hold_chop', side_effect=swing)):
        tc._execute_chop_and_pickup(
            rt, Mock(), vision, Mock(), None, None, ref_frame=Mock(), grid=None, forced_tree_dir='east',
            face_seconds=layout.turn_ms / 1000, face_wait_s=layout.face_wait_ms / 1000,
            chop_hits=3, chop_interval_s=1.7, pickup_hold_s=1.0, auto_eat=True, chop_hold_s=3.5,
        )
    assert events == [('right', 0.02), ('wait', 0.5), ('swing', 0.5)]


@pytest.mark.parametrize('dy', [-118, 0, 142])
def test_measure_translation_excludes_player(dy):
    import numpy as np
    from maapetit.agent.action.tree_chopping_blind import _background_shift

    frame = np.random.default_rng(42).integers(0, 256, (720, 1280, 3), dtype=np.uint8)
    moved = np.roll(frame, dy, axis=0)
    moved[:, 550:730] = 0
    assert f'Δy={dy:+.1f}px' in _background_shift(frame, moved)
    assert 'px' not in _background_shift(np.zeros_like(frame), moved)


def test_pickup_probe_uses_last_existing_capture():
    runtime = Mock(stopped=False)
    runtime.capture.side_effect = ['first', 'second']
    frames = []
    with (patch.object(tc, '_hold_binding_timed'), patch.object(tc, '_has_vitality_exhausted_toast', return_value=False)):
        result = tc._pickup_after_chop(runtime, Mock(), Mock(ready=True), 1.0, 0, 'east', on_pickup_frame=frames.append)
    assert result[0] == 'ok'
    assert frames == ['second']
    assert runtime.capture.call_count == 2


@pytest.mark.parametrize('wait_ms', [0, 350, 500, 2000])
def test_every_lane_turn_waits_before_walking(wait_ms):
    rt = Mock(stopped=False, display_profile=tc.Runtime.display_profile)
    events = []
    rt.sleep.side_effect = lambda seconds: events.append(('wait', seconds))
    rt.hold_key.side_effect = lambda key, duration: events.append(('walk', key, duration)) or True
    layout = BlindLayout.parse({'rows': 2, 'columns': 3, 'turn_wait_ms': str(wait_ms)})
    with (patch.object(tc, 'ensure_axe_equipped', return_value=True), patch.object(tc, '_ensure_walk_mode'),
          patch.object(tc, '_hold_binding_timed', side_effect=lambda _, k, s: events.append(('turn', k, s))),
          patch.object(tc, '_has_vitality_exhausted_toast', return_value=False),
          patch.object(tc, '_execute_chop_and_pickup', return_value=('ok', 0, 'east')) as chop):
        assert run_blind_tree_route(rt, layout)
    assert chop.call_count == 6
    assert chop.call_args.kwargs['face_wait_s'] == 0.5
    turns = [i for i, event in enumerate(events) if event[0] == 'turn']
    assert len(turns) == 10
    for i in turns:
        assert events[i][2] == 0.02
        assert events[i + 1] == ('wait', wait_ms / 1000)
        assert events[i + 2][:2] == ('walk', events[i][1])


def test_turn_wait_default_and_bounds():
    assert BlindLayout.parse({}).turn_wait_ms == 500
    for value in (-1, 2001, '0.5'):
        with pytest.raises(ValueError):
            BlindLayout.parse({'turn_wait_ms': value})


@pytest.mark.parametrize('span', [2, 5, 21])
@pytest.mark.parametrize('side', ['left', 'right'])
def test_top_span_counts_both_endpoints(span, side):
    layout = BlindLayout.parse({'across': str(span), 'side': side, 'side_ms': 240, 'rows': 1, 'columns': 4})
    assert [s.ms for s in layout.route() if s.kind == 'walk' and s.direction == side] == [
        (span - 1) * 240, 240, (span - 1) * 240,
    ]


def test_top_span_validation_and_default():
    assert BlindLayout.parse({}).across == 5
    for bad in (0, 1, 22, '3.5'):
        with pytest.raises(ValueError):
            BlindLayout.parse({'across': bad})


@pytest.mark.parametrize('span', [2, 3, 5, 21])
@pytest.mark.parametrize('side', ['left', 'right'])
def test_bottom_span_counts_both_endpoints(span, side):
    layout = BlindLayout.parse({'bridge': str(span), 'side': side, 'side_ms': 240, 'rows': 1, 'columns': 4})
    assert [s.ms for s in layout.route() if s.kind == 'walk' and s.direction == side] == [
        960, (span - 1) * 240, 960,
    ]


def test_bottom_span_validation_and_default():
    assert BlindLayout.parse({}).bridge == 2
    for bad in (0, 1, 22, '2.5'):
        with pytest.raises(ValueError):
            BlindLayout.parse({'bridge': bad})


def test_blind_task_defaults_match_runtime():
    import json
    from pathlib import Path

    root = Path(__file__).resolve().parents[1]
    config = json.loads((root / 'tasks/TreeChopping.json').read_bytes())
    options = config['option']
    node = json.loads((root / 'resource/pipeline/common.json').read_bytes())['MaaPetit_TreeChopping']
    params = node['custom_action_param'].copy()
    assert params['route_style'] == options['TreeChopping_Route']['default_case'] == tc.DEFAULT_ROUTE_STYLE == 'line'
    assert params['chop_hold_s'] == float(options['TreeChopping_ChopHold']['inputs'][0]['default']) == 3.5
    assert config['task'][0]['option'] == ['TreeChopping_Route']
    assert not {'TreeChopping_BlindEntry', 'TreeChopping_BlindTaps', 'TreeChopping_BlindAutoEat'}.intersection(options)
    for case in options['TreeChopping_Route']['cases']:
        children = set(case['option'])
        assert 'TreeChopping_AutoEat' in children
        assert ('TreeChopping_ChopHold' in children) == (case['name'] in ('line', 'low_angle_backward'))
        assert ('TreeChopping_BlindChopHold' in children) == (case['name'] == 'blind')
    assert options['TreeChopping_BlindChopHold']['inputs'][0]['default'] == '1.5'
    assert options['TreeChopping_BlindChopHold']['pipeline_override']['MaaPetit_TreeChopping']['custom_action_param'] == {'blind_chop_hold_s': '{seconds}'}
    for name, option in options.items():
        if not name.startswith('TreeChopping_Blind'):
            continue
        if option['type'] == 'input':
            params.update({field['name']: field['default'] for field in option['inputs']})
        else:
            case = next(c for c in option['cases'] if c['name'] == option['default_case'])
            params.update(case['pipeline_override']['MaaPetit_TreeChopping']['custom_action_param'])
    layout = BlindLayout.parse(params)
    assert layout == BlindLayout()
    assert (layout.rows, layout.columns, layout.spacing, layout.across, layout.bridge) == (4, 4, 1, 5, 2)
    assert (layout.up_ms, layout.down_ms, layout.side_ms, layout.turn_ms) == (240, 240, 240, 20)
    assert (layout.face_wait_ms, layout.turn_wait_ms, layout.pickup_wait_ms, layout.pickup_ms) == (500, 500, 1000, 1000)


@pytest.mark.parametrize('extra, hold, eat', [({}, 1.5, False),
    ({'auto_eat': True}, 1.5, True),
    ({'blind_chop_hold_s': '2.25', 'blind_auto_eat': True}, 2.25, True),
    ({'blind_chop_hold_s': '2.25', 'auto_eat': True, 'blind_auto_eat': False}, 2.25, False),
    ({'blind_chop_hold_s': 'nan', 'auto_eat': True}, 1.5, True)])
def test_blind_action_uses_shared_auto_eat_and_ignores_legacy_hold(extra, hold, eat):
    import json
    from maapetit.agent.telemetry import telemetry_scope
    params = {'route_style': 'blind', 'chop_hold_s': 6.0, 'auto_eat': False, 'pickup_hold_s': 3.0, **extra}
    with (telemetry_scope() as metrics,
          patch.object(tc, 'Runtime'),
          patch('maapetit.agent.action.tree_chopping_blind.run_blind_tree_route', return_value=True) as run):
        assert tc.TreeChoppingAction.run.__wrapped__(tc.TreeChoppingAction(), Mock(),
                                                   Mock(custom_action_param=json.dumps(params)))
    layout = run.call_args.args[1]
    assert (layout.chop_hold_s, layout.auto_eat, layout.pickup_ms) == (hold, eat, 1000)
    assert metrics['route_style'] == 'blind'


def test_orchard_action_records_route_style_telemetry():
    import json
    from maapetit.agent.telemetry import telemetry_scope

    params = dict(route_style='orchard_select', orchard_code='', orchard_heading='north', auto_eat=True)
    with (telemetry_scope() as metrics,
          patch.object(tc, 'Runtime'),
          patch('maapetit.agent.action.tree_chopping_orchard.run_orchard', return_value=True) as run):
        assert tc.TreeChoppingAction.run.__wrapped__(tc.TreeChoppingAction(), Mock(),
                                                   Mock(custom_action_param=json.dumps(params)))
    run.assert_called_once()
    assert metrics['route_style'] == 'orchard_select'


def test_blind_logs_stopped_summary_on_navigation_error():
    rt = Mock(stopped=False, display_profile=tc.Runtime.display_profile)

    def stop_on_hold(*_):
        rt.stopped = True
        raise tc.NavigationError("stopped")

    rt.hold_key.side_effect = stop_on_hold
    with (patch.object(tc, 'ensure_axe_equipped', return_value=True), patch.object(tc, '_ensure_walk_mode'),
          patch.object(tc, '_hold_binding_timed'), patch.object(tc, '_log_stopped_summary') as summary):
        with pytest.raises(tc.NavigationError):
            run_blind_tree_route(rt, BlindLayout(rows=1, columns=1))
    summary.assert_called_once_with(rt, 0)
    rt._foreground_input.return_value.release.assert_called_once()


def test_face_wait_applies_to_reface_without_face_seconds():
    rt = Mock(stopped=False)
    vision = Mock(axe_action_ready=False)
    with (patch.object(tc, '_ensure_stamina', return_value=(True, 0, None)),
          patch.object(tc, '_hold_binding_timed'),
          patch.object(tc, '_hold_chop', return_value=('stopped', 0)) as hold):
        tc._execute_chop_and_pickup(
            rt, Mock(), vision, Mock(), None, None, ref_frame=Mock(), grid=None, forced_tree_dir='east',
            face_wait_s=0.33, chop_hits=3, chop_interval_s=1.7, pickup_hold_s=1.0, auto_eat=True, chop_hold_s=3.5,
        )
    assert hold.call_args.kwargs['reface_wait_s'] == 0.33
