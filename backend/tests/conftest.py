import pytest


@pytest.fixture(autouse=True)
def _allow_test_client_host(monkeypatch: pytest.MonkeyPatch) -> None:
    """Starlette's TestClient calls its server "testserver". test_api_guard.py tests the real rule."""
    monkeypatch.setenv("MACVECTOR_ALLOWED_HOSTS", "testserver")
    monkeypatch.delenv("MACVECTOR_ALLOWED_ORIGINS", raising=False)
    monkeypatch.delenv("MACVECTOR_API_TOKEN", raising=False)
