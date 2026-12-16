import importlib.util
import sys
import time
import os
from pathlib import Path
from types import ModuleType

import pytest


@pytest.fixture
def retention(monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "psycopg", ModuleType("psycopg"))

    source = (
        Path(__file__).resolve().parents[2]
        / "deploy/base/retention/retention.py"
    )
    spec = importlib.util.spec_from_file_location("retention", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    module.ROOT = tmp_path
    module.NORMAL = 10
    module.DEFECT = 120
    return module


@pytest.mark.parametrize("states,age,expected", [
    ([("normal", "not_required")], 5, True),
    ([("normal", "not_required")], 15, False),
    ([("defect", "not_required")], 60, True),
    ([("defect", "not_required")], 130, False),
    ([(None, "pending")], 1440, True),
    ([("normal", "finalized")], 1440, True),
    ([("defect", "finalized")], 1440, True),
    ([(None, "cancelled")], 15, False),
    (None, 1440, True),
])
def test_retention(retention, states, age, expected):
    image = retention.ROOT / "sample.png"
    image.write_bytes(b"test")
    timestamp = time.time() - age * 60
    os.utime(image, (timestamp, timestamp))

    retention.request_states = lambda: {"sample": states}
    retention.DRY_RUN = False
    retention.main()

    assert image.exists() == expected


def test_dry_run(retention):
    image = retention.ROOT / "sample.png"
    image.write_bytes(b"test")
    timestamp = time.time() - 3600
    os.utime(image, (timestamp, timestamp))

    retention.request_states = lambda: {
        "sample": [("normal", "not_required")]
    }
    retention.DRY_RUN = True
    retention.main()

    assert image.exists()