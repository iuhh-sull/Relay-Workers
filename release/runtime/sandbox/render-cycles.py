"""Trusted Blender entry point for one bounded render, run only inside bwrap."""
import json
import os
from pathlib import Path
import sys

import bpy

OUTPUT = Path('/work/output')


def report(**fields):
    tmp = OUTPUT / 'status.tmp'
    tmp.write_text(json.dumps(fields), encoding='ascii')
    os.replace(tmp, OUTPUT / 'status.json')


def choose_device(request):
    if request['mode'] == 'cpu':
        return 'CPU', 'CPU'
    prefs = bpy.context.preferences.addons['cycles'].preferences
    choices = ('OPTIX', 'CUDA') if request['backend'] == 'auto' else (request['backend'].upper(),)
    for backend in choices:
        try:
            prefs.compute_device_type = backend
            prefs.refresh_devices()
            candidates = [d for d in prefs.devices if d.type == backend and 'NVIDIA' in d.name.upper()]
            if not candidates:
                continue
            target = max(candidates, key=lambda d: '5080' in d.name)
            for device in prefs.devices:
                device.use = (device.type == backend and device.id == target.id or
                              request['mode'] == 'hybrid' and device.type == 'CPU')
            cpu = any(d.type == 'CPU' and d.use for d in prefs.devices)
            if prefs.has_active_device() and target.use and cpu == (request['mode'] == 'hybrid'):
                return backend, target.name + (' + CPU' if cpu else '')
        except (TypeError, ValueError, AttributeError, RuntimeError):
            continue
    return None, None


def main(q):
    # No user preferences, scene Python, arbitrary argv or file paths.
    bpy.context.preferences.filepaths.use_scripts_auto_execute = False
    report(stage='device')
    if 'cycles' not in bpy.context.preferences.addons:
        report(error='blender')
        return
    engine, device = choose_device(q)
    if not engine:
        report(error='gpu')
        return
    result = dict(engine=engine, device=device)
    if q['op'] == 'probe':
        report(stage='done', **result)
        return
    report(stage='scene', **result)
    try:
        loaded = bpy.ops.wm.open_mainfile(filepath='/work/scene.blend', load_ui=False, use_scripts=False)
    except (RuntimeError, ValueError):
        report(error='scene')
        return
    scene = bpy.context.scene
    # Linked files are never copied. Do not silently present missing dependencies
    # as an accurate render or follow paths in another project.
    if ('FINISHED' not in loaded or scene is None or scene.camera is None or
            any(not lib.packed_file for lib in bpy.data.libraries) or
            any(image.source in ('FILE', 'MOVIE', 'SEQUENCE', 'TILED') and image.filepath
                and not image.packed_file for image in bpy.data.images)):
        report(error='scene')
        return
    scene.frame_set(q['frame'])
    render = scene.render
    render.engine = 'CYCLES'
    scene.cycles.device = 'CPU' if engine == 'CPU' else 'GPU'
    scene.cycles.samples = q['samples']
    scene.cycles.time_limit = 0
    scene.cycles.shading_system = False
    render.resolution_x, render.resolution_y = q['width'], q['height']
    render.resolution_percentage = 100
    render.use_border = render.use_multiview = render.use_stamp = False
    render.use_compositing = render.use_sequencer = False
    render.image_settings.file_format = 'PNG'
    render.image_settings.color_mode = 'RGB'
    render.image_settings.color_depth = '8'
    render.use_file_extension = True
    render.filepath = '/work/output/frame.png'
    report(stage='render', **result)
    if 'FINISHED' not in bpy.ops.render.render(write_still=True, scene=scene.name):
        report(error='render')
        return
    report(stage='done', **result)


if __name__ == '__main__':
    main(json.loads(sys.argv[sys.argv.index('--') + 1]))
