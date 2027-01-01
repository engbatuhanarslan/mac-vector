import pytest


@pytest.fixture(autouse=True)
def _allow_test_client_host(monkeypatch: pytest.MonkeyPatch) -> None:
    """Starlette's TestClient calls its server "testserver". test_api_guard.py tests the real rule."""
    monkeypatch.setenv("MACVECTOR_ALLOWED_HOSTS", "testserver")
    monkeypatch.delenv("MACVECTOR_ALLOWED_ORIGINS", raising=False)
    monkeypatch.delenv("MACVECTOR_API_TOKEN", raising=False)


@pytest.fixture(autouse=True)
def _no_real_pcan_driver(monkeypatch: pytest.MonkeyPatch) -> None:
    """Tests never touch a PEAK adapter, also where the driver is installed."""
    from can.interfaces.pcan import basic, pcan

    def unavailable() -> None:
        raise OSError("The PCAN driver is switched off in tests")

    monkeypatch.setattr(basic, "PCANBasic", unavailable)
    monkeypatch.setattr(pcan, "PCANBasic", unavailable)
