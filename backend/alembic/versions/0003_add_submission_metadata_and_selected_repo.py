"""Add selected_repo on users and metadata columns on synced_submissions.

Revision ID: 0003_sub_meta_selected_repo
Revises: 0002_add_synced_submissions
Create Date: 2026-12-17 02:05:00.000000

"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0003_sub_meta_selected_repo"
down_revision: Union[str, Sequence[str], None] = "0002_add_synced_submissions"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Add nullable repo preference and submission history metadata columns."""
    op.add_column("users", sa.Column("selected_repo", sa.String(length=255), nullable=True))

    op.add_column(
        "synced_submissions",
        sa.Column("question_frontend_id", sa.String(length=32), nullable=True),
    )
    op.add_column(
        "synced_submissions",
        sa.Column("title", sa.String(length=255), nullable=True),
    )
    op.add_column(
        "synced_submissions",
        sa.Column("lang", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "synced_submissions",
        sa.Column("runtime_display", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "synced_submissions",
        sa.Column("memory_display", sa.String(length=64), nullable=True),
    )
    op.add_column(
        "synced_submissions",
        sa.Column("runtime_percentile", sa.Float(), nullable=True),
    )
    op.create_index(
        op.f("ix_synced_submissions_user_updated"),
        "synced_submissions",
        ["user_id", "updated_at"],
        unique=False,
    )


def downgrade() -> None:
    """Drop submission metadata columns, index, and users.selected_repo."""
    op.drop_index(op.f("ix_synced_submissions_user_updated"), table_name="synced_submissions")
    op.drop_column("synced_submissions", "runtime_percentile")
    op.drop_column("synced_submissions", "memory_display")
    op.drop_column("synced_submissions", "runtime_display")
    op.drop_column("synced_submissions", "lang")
    op.drop_column("synced_submissions", "title")
    op.drop_column("synced_submissions", "question_frontend_id")
    op.drop_column("users", "selected_repo")
