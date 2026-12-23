"""Meeting tool calls after schema validation, shared by live and offline platforms."""
from typing import Literal, NotRequired, Protocol, Required, TypedDict

from capability.sdk.python.yimi_receipt import unknown, unknown_fact


class MeetingCallArguments(TypedDict, total=False):
    context: Required[dict[str, object]]
    target_id: str
    utterance_id: str
    snapshot_ref: str
    frame_refs: list[str]
    base_snapshot_ref: str
    suggestion_ids: list[str]
    plan_id: str
    plan_sha256: str
    idempotency_key: str
    operation_id: str


class MeetingReceipt(TypedDict):
    receipt: Literal[1]
    status: dict[str, str]
    content: list[dict[str, str]]
    effects: list[dict[str, object]]
    values: list[dict[str, object]]
    unknowns: list[dict[str, str]]
    next: dict[str, object]
    work_items: NotRequired[list[dict[str, object]]]


class PlatformPort(Protocol):
    def invoke(self, tool: str, arguments: MeetingCallArguments) -> MeetingReceipt: ...


class UnwiredPlatform:
    def invoke(self, tool, arguments):
        about = arguments.get('target_id', 'presentation-discovery')
        return unknown(
            status={'reason_code': 'MEETING_ADAPTER_NOT_WIRED'},
            unknowns=[unknown_fact(about, 'Live platform adapter is not wired.')],
            next={'retry': 'after_check', 'check_with': 'edit_status',
                  'waiting_on': 'external', 'waiting_detail': 'device'},
        )
