"""The packaged engine must not write into its own installation folder."""

import os
from pathlib import Path
import subprocess
import sys


def test_import_in_the_packaged_engine_creates_no_folders(tmp_path: Path) -> None:
    recordings = tmp_path / "package" / "recordings"
    scripts = tmp_path / "package" / "automation_scripts"
    code = "import sys; sys.frozen = True; import macvector.api.server as s; assert not hasattr(s, 'app')"
    env = {**os.environ, "MACVECTOR_RECORDINGS_DIR": str(recordings), "MACVECTOR_SCRIPTS_DIR": str(scripts)}
    result = subprocess.run(
        [sys.executable, "-c", code], cwd=Path(__file__).parents[1], env=env, capture_output=True, text=True, timeout=60
    )
    assert result.returncode == 0, result.stderr
    assert not (tmp_path / "package").exists()
