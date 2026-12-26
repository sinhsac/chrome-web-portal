#!/usr/bin/env python3
"""
Lightweight persistent X11 XTest input bridge using libX11 + libXtst via ctypes.
Reads newline-delimited JSON commands from stdin to perform native X11 clicks,
drags, wheel scrolling, and key presses on DISPLAY (e.g. :99).
"""
import ctypes
import json
import os
import sys

libX11 = ctypes.CDLL("libX11.so.6")
libXtst = ctypes.CDLL("libXtst.so.6")

libX11.XOpenDisplay.argtypes = [ctypes.c_char_p]
libX11.XOpenDisplay.restype = ctypes.c_void_p
libX11.XFlush.argtypes = [ctypes.c_void_p]
libX11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
libX11.XKeysymToKeycode.restype = ctypes.c_uint
libX11.XStringToKeysym.argtypes = [ctypes.c_char_p]
libX11.XStringToKeysym.restype = ctypes.c_ulong

libXtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
libXtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
libXtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]

disp_name = os.environ.get("DISPLAY", ":99").encode("utf-8")
dpy = libX11.XOpenDisplay(disp_name)
if not dpy:
    sys.stderr.write(f"Failed to open X11 display {disp_name.decode()}\n")
    sys.exit(1)

BTN_MAP = {"left": 1, "middle": 2, "right": 3}
KEYSYM_MAP = {
    "Enter": "Return",
    "Backspace": "BackSpace",
    "Tab": "Tab",
    "Escape": "Escape",
    "Delete": "Delete",
    "ArrowUp": "Up",
    "ArrowDown": "Down",
    "ArrowLeft": "Left",
    "ArrowRight": "Right",
    "PageUp": "Prior",
    "PageDown": "Next",
    "Home": "Home",
    "End": "End",
    " ": "space",
}


def press_keysym(name, down=True):
    ks = libX11.XStringToKeysym(name.encode("utf-8"))
    if not ks:
        return
    kc = libX11.XKeysymToKeycode(dpy, ks)
    if kc:
        libXtst.XTestFakeKeyEvent(dpy, kc, 1 if down else 0, 0)


def tap_keysym(name, shift=False, ctrl=False):
    if ctrl:
        press_keysym("Control_L", True)
    if shift:
        press_keysym("Shift_L", True)
    press_keysym(name, True)
    press_keysym(name, False)
    if shift:
        press_keysym("Shift_L", False)
    if ctrl:
        press_keysym("Control_L", False)


for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        cmd = json.loads(raw)
        kind = cmd.get("kind")
        if kind == "mouse":
            x = max(0, int(round(cmd.get("x", 0))))
            y = max(0, int(round(cmd.get("y", 0))))
            mtype = cmd.get("type")
            libXtst.XTestFakeMotionEvent(dpy, -1, x, y, 0)
            if mtype == "mousePressed":
                btn = BTN_MAP.get(cmd.get("button", "left"), 1)
                libXtst.XTestFakeButtonEvent(dpy, btn, 1, 0)
            elif mtype == "mouseReleased":
                btn = BTN_MAP.get(cmd.get("button", "left"), 1)
                libXtst.XTestFakeButtonEvent(dpy, btn, 0, 0)
            elif mtype == "mouseWheel":
                dy = float(cmd.get("deltaY", 0))
                if dy != 0:
                    wbtn = 5 if dy > 0 else 4
                    steps = max(1, min(6, int(abs(dy) / 80) or 1))
                    for _ in range(steps):
                        libXtst.XTestFakeButtonEvent(dpy, wbtn, 1, 0)
                        libXtst.XTestFakeButtonEvent(dpy, wbtn, 0, 0)
            libX11.XFlush(dpy)
        elif kind == "key":
            key = cmd.get("key", "")
            if key == "Shift+Tab":
                tap_keysym("Tab", shift=True)
            elif key == "Ctrl+A":
                tap_keysym("a", ctrl=True)
            elif key == "ClearField":
                tap_keysym("a", ctrl=True)
                tap_keysym("BackSpace")
            elif key in KEYSYM_MAP:
                tap_keysym(KEYSYM_MAP[key])
            elif len(key) == 1:
                ks_name = key
                tap_keysym(ks_name, shift=key.isupper())
            libX11.XFlush(dpy)
    except Exception as exc:
        sys.stderr.write(f"x11InputWorker error: {exc}\n")
        sys.stderr.flush()
