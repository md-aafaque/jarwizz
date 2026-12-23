import threading

import pytest

import hotkey


@pytest.mark.parametrize("pressed, expected", [
    ({"ctrl_l", "shift"}, True), ({"ctrl_r", "shift_r", "a"}, True),
    ({"ctrl_l"}, False), ({"shift"}, False), (set(), False),
])
def test_combo_needs_both_keys(pressed, expected):
    assert hotkey._combo_held(pressed) is expected


def test_keys_typed_by_jarwizz_itself_are_ignored():
    assert hotkey._is_synthetic("ydotoold virtual device")
    assert not hotkey._is_synthetic("Logitech K380")


def test_wayland_never_falls_back_to_pynput(monkeypatch):
    def fail(event):
        raise RuntimeError("no readable keyboard")

    monkeypatch.setattr(hotkey.sys, "platform", "linux")
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    monkeypatch.setattr(hotkey, "_start_evdev", fail)
    monkeypatch.setattr(hotkey, "_start_pynput", lambda event: "pynput")
    with pytest.raises(RuntimeError, match="no readable keyboard"):
        hotkey.start(threading.Event())

    monkeypatch.delenv("WAYLAND_DISPLAY")
    monkeypatch.setenv("XDG_SESSION_TYPE", "x11")
    assert hotkey.start(threading.Event()) == "pynput"
