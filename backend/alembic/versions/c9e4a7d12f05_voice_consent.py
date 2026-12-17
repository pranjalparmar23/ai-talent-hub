"""record the agreement to voice recording on the user

Revision ID: c9e4a7d12f05
Revises: 7a3d9f2b6c18
Create Date: 2026-12-17 12:00:00.000000

Adds two nullable columns to users: when the candidate agreed to record their voice for
spoken interview answers, and the version of the text they agreed to. Rows that already
exist keep NULL in both, which the API reads as "has not agreed yet".
"""

from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "c9e4a7d12f05"
down_revision: Union[str, None] = "7a3d9f2b6c18"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("users", sa.Column("voice_consent_at", sa.DateTime(), nullable=True))
    op.add_column(
        "users", sa.Column("voice_consent_version", sa.String(), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("users", "voice_consent_version")
    op.drop_column("users", "voice_consent_at")
