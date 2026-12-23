import pytest

from melinda_maaf.gateway import prepare_action
from melinda_maaf.policy import authorize


@pytest.mark.parametrize("risk", ["L0", "L1", "L2"])
def test_authorize_allows_low_risk_tools_for_approved_actor(risk):
    decision = authorize("melinda.finance.summary", risk, "ALL_ACCESS", frozenset({"ALL_ACCESS"}))
    assert decision.outcome == "allow"
    assert decision.human_required is False


def test_authorize_l3_requires_preapproval():
    denied = authorize("melinda.social.publish", "L3", "ALL_ACCESS", frozenset({"ALL_ACCESS"}), preapproved=False)
    assert denied.outcome == "approval_required"
    assert denied.human_required is True

    allowed = authorize("melinda.social.publish", "L3", "ALL_ACCESS", frozenset({"ALL_ACCESS"}), preapproved=True)
    assert allowed.outcome == "allow"
    assert allowed.human_required is False


def test_authorize_l4_always_requires_approval():
    decision = authorize(
        "melinda.satusehat.patient_lookup",
        "L4",
        "ALL_ACCESS",
        frozenset({"ALL_ACCESS"}),
        preapproved=True,
    )
    assert decision.outcome == "approval_required"
    assert decision.human_required is True


def test_authorize_l5_is_human_only():
    decision = authorize(
        "melinda.clinical.red_flag.check",
        "L5",
        "ALL_ACCESS",
        frozenset({"ALL_ACCESS"}),
        preapproved=True,
    )
    assert decision.outcome == "human_only"
    assert decision.human_required is True


def test_authorize_denies_unknown_or_unapproved_role():
    for role in ("UNAPPROVED", "PARMA", "ALFRED", "LUNA", "DIR"):
        decision = authorize("melinda.finance.summary", "L0", role, frozenset({"ALL_ACCESS"}))
        assert decision.outcome == "deny"
        assert decision.human_required is True

    no_grant = authorize("melinda.finance.summary", "L0", "ALL_ACCESS", frozenset())
    assert no_grant.outcome == "deny"
    assert no_grant.human_required is True

    none_grant = authorize("melinda.finance.summary", "L0", "ALL_ACCESS", None)
    assert none_grant.outcome == "deny"
    assert none_grant.human_required is True


def test_authorize_denies_unknown_risk_class():
    decision = authorize("melinda.finance.summary", "L9", "ALL_ACCESS", frozenset({"ALL_ACCESS"}))
    assert decision.outcome == "deny"
    assert decision.human_required is True


def test_authorize_all_access_keeps_l3_to_l5_gates_intact():
    low = authorize("melinda.finance.summary", "L0", "ALL_ACCESS", frozenset(), all_access=True)
    assert low.outcome == "allow"
    assert low.human_required is False

    # Non-ALL_ACCESS actor never benefits from all_access=True.
    other = authorize("melinda.finance.summary", "L0", "UNAPPROVED", frozenset(), all_access=True)
    assert other.outcome == "deny"

    l3 = authorize("melinda.social.publish", "L3", "ALL_ACCESS", frozenset(), preapproved=False, all_access=True)
    assert l3.outcome == "approval_required"
    assert l3.human_required is True

    l4 = authorize("melinda.satusehat.patient_lookup", "L4", "ALL_ACCESS", frozenset(), all_access=True)
    assert l4.outcome == "approval_required"
    assert l4.human_required is True

    l5 = authorize("melinda.clinical.red_flag.check", "L5", "ALL_ACCESS", frozenset(), all_access=True)
    assert l5.outcome == "human_only"
    assert l5.human_required is True


def test_prepare_action_validates_purpose_and_request_id():
    with pytest.raises(ValueError, match="purpose is required"):
        prepare_action(
            tool="melinda.finance.summary",
            payload={},
            risk_class="L0",
            actor="ALL_ACCESS",
            allowed_roles=frozenset({"ALL_ACCESS"}),
            purpose="   ",
            request_id="req-1",
        )

    with pytest.raises(ValueError, match="request_id is required"):
        prepare_action(
            tool="melinda.finance.summary",
            payload={},
            risk_class="L0",
            actor="ALL_ACCESS",
            allowed_roles=frozenset({"ALL_ACCESS"}),
            purpose="Ringkasan",
            request_id=" ",
        )


def test_prepare_action_returns_envelope_only_when_allowed():
    ready = prepare_action(
        tool="melinda.finance.summary",
        payload={"period": "2026-11"},
        risk_class="L0",
        actor="ALL_ACCESS",
        allowed_roles=frozenset({"ALL_ACCESS"}),
        purpose=" Ringkasan ",
        request_id="req-1",
        all_access=True,
    )
    assert ready["status"] == "ready"
    assert ready["human_required"] is False
    assert ready["envelope"] == {
        "request_id": "req-1",
        "tool": "melinda.finance.summary",
        "actor": "ALL_ACCESS",
        "purpose": "Ringkasan",
        "risk_class": "L0",
        "preapproved": False,
        "payload": {"period": "2026-11"},
        "all_access": True,
    }

    blocked = prepare_action(
        tool="melinda.clinical.red_flag.check",
        payload={"text": "demam"},
        risk_class="L5",
        actor="ALL_ACCESS",
        allowed_roles=frozenset({"ALL_ACCESS"}),
        purpose="Triase",
        request_id="req-2",
        all_access=True,
    )
    assert blocked["status"] == "human_only"
    assert blocked["human_required"] is True
    assert "envelope" not in blocked
