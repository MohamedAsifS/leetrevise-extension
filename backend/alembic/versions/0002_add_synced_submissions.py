"""Add synced_submissions table for backend upload idempotency.

Revision ID: 0002_add_synced_submissions
Revises: 0001_initial
Create Date: 2026-12-16 00:00:00.000000

"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0002_add_synced_submissions"
down_revision: Union[str, Sequence[str], None] = "0001_initial"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Create synced_submissions table and unique constraint."""
    op.create_table(
        "synced_submissions",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("submission_id", sa.String(length=64), nullable=False),
        sa.Column("repo_path", sa.String(length=255), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "user_id",
            "submission_id",
            name="uq_synced_submissions_user_submission",
        ),
    )
    op.create_index(
        op.f("ix_synced_submissions_user_id"),
        "synced_submissions",
        ["user_id"],
        unique=False,
    )


def downgrade() -> None:
    """Drop synced_submissions table."""
    op.drop_index(op.f("ix_synced_submissions_user_id"), table_name="synced_submissions")
    op.drop_table("synced_submissions")
