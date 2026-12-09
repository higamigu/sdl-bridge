"""Combined auth + public Strawberry schema for frontend codegen.

Applications with separate auth and public GraphQL roots cannot simply point a
frontend codegen target at two SDL files: both files declare their own
``schema { ... }`` block, so the last root wins. ``merge_types`` produces one
mutation root that ``sdl-bridge export`` can emit as a single canonical target.
"""

from __future__ import annotations

import strawberry
from strawberry.tools import merge_types

from app.graphql.schema import AuthMutation, AuthQuery, PublicMutation

CombinedMutation = merge_types("CombinedMutation", (AuthMutation, PublicMutation))
combined_schema = strawberry.Schema(query=AuthQuery, mutation=CombinedMutation)


def create_combined_schema() -> strawberry.Schema:
    """Zero-argument factory alternative for ``sdl-bridge export`` targets."""

    return combined_schema
