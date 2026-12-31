"""Portable, versioned workspace data. Project files never contain running jobs."""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

from .models import ChannelConfig, TxMessage

CURRENT_PROJECT_VERSION: Literal[2] = 2


class EmbeddedDbc(BaseModel):
    dbc_id: str = Field(pattern=r"^[a-zA-Z0-9_-]+$")
    filename: str
    content: str = Field(min_length=1)


class Project(BaseModel):
    format: Literal["macvector"]
    version: Literal[1, 2]
    channels: list[ChannelConfig] = Field(min_length=1)
    databases: list[EmbeddedDbc]
    tx_messages: list[TxMessage]
