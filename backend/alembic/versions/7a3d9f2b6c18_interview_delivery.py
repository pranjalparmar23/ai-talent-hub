"""save the delivery numbers of an interview's spoken answers

Revision ID: 7a3d9f2b6c18
Revises: e5b1c7a49d20
Create Date: 2026-12-15 11:00:00.000000

Adds one nullable column to interview_sessions: a list with one entry for every
spoken answer (pace, filler words and long pauses, as numbers only). Rows that already
exist keep NULL, which the API reads as "nothing was spoken".
"""

from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision: str = "7a3d9f2b6c18"
down_revision: Union[str, None] = "e5b1c7a49d20"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "interview_sessions",
        sa.Column("delivery", postgresql.JSON(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("interview_sessions", "delivery")
