"""Unit tests for EvaluationAgent.

Focus:
  - overall_score is computed in code, never trusted from the LLM
  - scores are clamped to 0-10; missing dimensions are filled sensibly
  - every failure mode returns the fallback shape (never raises)
  - spoken answers (Phase 8): marked in the transcript, with a note that the text came
    from speech recognition, and no number about how they sounded
"""

import pytest

from app.agents.shared.evaluation_agent import (
    DIMENSIONS,
    EvaluationAgent,
)
from app.llm.prompts.evaluation_prompts import SPOKEN_ANSWERS_NOTE
from tests.unit.agents._fakes import FakeChain, FakeMsg

HISTORY = [
    {"role": "ai", "content": "Tell me about a hard bug."},
    {"role": "human", "content": "I fixed a race condition in our queue consumer."},
]


@pytest.fixture
def agent(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "test-key")
    return EvaluationAgent()


class TestHappyPath:
    @pytest.mark.asyncio
    async def test_flat_json_normalized(self, agent):
        agent.chain = FakeChain(
            response=FakeMsg(
                """
        {"communication": 8, "technical_knowledge": 6, "problem_solving": 7,
         "confidence": 7, "overall": 10,
         "strengths": ["Clear structure"], "improvements": ["Quantify impact"],
         "summary": "Solid answer."}
        """
            )
        )

        result = await agent.evaluate_interview(
            HISTORY, company="Amazon", role="SDE II"
        )

        assert result["scores"] == {
            "communication": 8.0,
            "technical_knowledge": 6.0,
            "problem_solving": 7.0,
            "confidence": 7.0,
        }
        # mean of the four = 7.0 — the LLM's own "overall": 10 is ignored
        assert result["overall_score"] == 7.0
        assert result["strengths"] == ["Clear structure"]
        assert result["improvements"] == ["Quantify impact"]
        assert result["summary"] == "Solid answer."
        assert "_parse_error" not in result

    @pytest.mark.asyncio
    async def test_nested_scores_object_accepted(self, agent):
        agent.chain = FakeChain(
            response=FakeMsg(
                '{"scores": {"communication": 5, "technical_knowledge": 5,'
                ' "problem_solving": 5, "confidence": 5}}'
            )
        )
        result = await agent.evaluate_interview(HISTORY)
        assert result["overall_score"] == 5.0

    @pytest.mark.asyncio
    async def test_markdown_fenced_json_parsed(self, agent):
        agent.chain = FakeChain(
            response=FakeMsg(
                '```json\n{"communication": 9, "technical_knowledge": 9,'
                ' "problem_solving": 9, "confidence": 9}\n```'
            )
        )
        result = await agent.evaluate_interview(HISTORY)
        assert result["overall_score"] == 9.0

    @pytest.mark.asyncio
    async def test_prompt_receives_dialogue_and_context(self, agent):
        chain = FakeChain(
            response=FakeMsg(
                '{"communication": 1, "technical_knowledge": 1,'
                ' "problem_solving": 1, "confidence": 1}'
            )
        )
        agent.chain = chain

        await agent.evaluate_interview(HISTORY, company="Amazon", role="SDE II")

        sent = chain.calls[0]
        assert sent["company"] == "Amazon"
        assert sent["role"] == "SDE II"
        assert "Interviewer: Tell me about a hard bug." in sent["history"]
        assert "Candidate: I fixed a race condition" in sent["history"]


class TestNormalization:
    @pytest.mark.asyncio
    async def test_scores_clamped_to_0_10(self, agent):
        agent.chain = FakeChain(
            response=FakeMsg(
                '{"communication": 15, "technical_knowledge": -3,'
                ' "problem_solving": 5, "confidence": 5}'
            )
        )
        result = await agent.evaluate_interview(HISTORY)
        assert result["scores"]["communication"] == 10.0
        assert result["scores"]["technical_knowledge"] == 0.0

    @pytest.mark.asyncio
    async def test_missing_dimension_filled_with_mean_of_others(self, agent):
        agent.chain = FakeChain(
            response=FakeMsg(
                '{"communication": 8, "technical_knowledge": 6,'
                ' "problem_solving": "n/a"}'
            )
        )
        result = await agent.evaluate_interview(HISTORY)
        assert result["scores"]["problem_solving"] == 7.0
        assert result["scores"]["confidence"] == 7.0

    @pytest.mark.asyncio
    async def test_string_numbers_coerced(self, agent):
        agent.chain = FakeChain(
            response=FakeMsg(
                '{"communication": "7.5", "technical_knowledge": "7.5",'
                ' "problem_solving": "7.5", "confidence": "7.5"}'
            )
        )
        result = await agent.evaluate_interview(HISTORY)
        assert result["overall_score"] == 7.5

    @pytest.mark.asyncio
    async def test_lists_capped_and_cleaned(self, agent):
        agent.chain = FakeChain(
            response=FakeMsg(
                '{"communication": 5, "technical_knowledge": 5,'
                ' "problem_solving": 5, "confidence": 5,'
                ' "strengths": ["a", "b", "", null, "c", "d", "e", "f"],'
                ' "improvements": "not a list"}'
            )
        )
        result = await agent.evaluate_interview(HISTORY)
        assert result["strengths"] == ["a", "b", "c", "d"]
        assert result["improvements"] == []

    @pytest.mark.asyncio
    async def test_missing_summary_is_none(self, agent):
        agent.chain = FakeChain(
            response=FakeMsg(
                '{"communication": 5, "technical_knowledge": 5,'
                ' "problem_solving": 5, "confidence": 5}'
            )
        )
        result = await agent.evaluate_interview(HISTORY)
        assert result["summary"] is None


class TestFallback:
    @pytest.mark.asyncio
    async def test_unparseable_output(self, agent):
        agent.chain = FakeChain(response=FakeMsg("I think they did great!"))
        result = await agent.evaluate_interview(HISTORY)

        assert result["_parse_error"] is True
        assert result["overall_score"] == 0.0
        assert set(result["scores"]) == set(DIMENSIONS)

    @pytest.mark.asyncio
    async def test_json_without_any_scores(self, agent):
        agent.chain = FakeChain(response=FakeMsg('{"summary": "hmm"}'))
        result = await agent.evaluate_interview(HISTORY)
        assert result["_parse_error"] is True

    @pytest.mark.asyncio
    async def test_non_object_json(self, agent):
        agent.chain = FakeChain(response=FakeMsg("[1, 2, 3]"))
        result = await agent.evaluate_interview(HISTORY)
        assert result["_parse_error"] is True

    @pytest.mark.asyncio
    async def test_llm_exception(self, agent):
        agent.chain = FakeChain(exc=Exception("Groq rate limit"))
        result = await agent.evaluate_interview(HISTORY)
        assert result["_parse_error"] is True

    @pytest.mark.asyncio
    async def test_fallback_is_not_shared_between_calls(self, agent):
        agent.chain = FakeChain(exc=Exception("boom"))
        first = await agent.evaluate_interview(HISTORY)
        first["scores"]["communication"] = 99
        first["strengths"].append("mutated")

        second = await agent.evaluate_interview(HISTORY)
        assert second["scores"]["communication"] == 0.0
        assert second["strengths"] == []

    @pytest.mark.asyncio
    async def test_empty_history_still_safe(self, agent):
        chain = FakeChain(exc=Exception("boom"))
        agent.chain = chain
        await agent.evaluate_interview([])
        assert chain.calls[0]["history"] == "(empty transcript)"


GOOD = FakeMsg(
    '{"communication": 5, "technical_knowledge": 5,'
    ' "problem_solving": 5, "confidence": 5}'
)
THREE_ANSWERS = [
    {"role": "ai", "content": "Q1?"},
    {"role": "human", "content": "first answer"},
    {"role": "ai", "content": "Q2?"},
    {"role": "human", "content": "second answer"},
    {"role": "ai", "content": "Q3?"},
    {"role": "human", "content": "third answer"},
]


def lines(sent: dict) -> list[str]:
    return sent["history"].split("\n")


def rendered(agent, sent: dict) -> str:
    """The prompt as the model would receive it."""
    return agent.prompt.format_messages(**sent)[0].content


class TestSpokenAnswers:
    @pytest.mark.asyncio
    async def test_a_spoken_answer_is_marked_in_the_transcript(self, agent):
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(THREE_ANSWERS, spoken_answers=[2])

        assert lines(chain.calls[0]) == [
            "Interviewer: Q1?",
            "Candidate: first answer",
            "Interviewer: Q2?",
            "Candidate (spoken): second answer",
            "Interviewer: Q3?",
            "Candidate: third answer",
        ]

    @pytest.mark.asyncio
    async def test_several_spoken_answers_are_marked(self, agent):
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(THREE_ANSWERS, spoken_answers={1, 3})

        marked = [line for line in lines(chain.calls[0]) if "(spoken)" in line]
        assert marked == [
            "Candidate (spoken): first answer",
            "Candidate (spoken): third answer",
        ]

    @pytest.mark.asyncio
    async def test_the_interviewer_is_never_marked(self, agent):
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(THREE_ANSWERS, spoken_answers=[1, 2, 3])

        assert all(
            "(spoken)" not in line
            for line in lines(chain.calls[0])
            if line.startswith("Interviewer")
        )

    @pytest.mark.asyncio
    async def test_the_prompt_gets_the_note_when_an_answer_was_spoken(self, agent):
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(THREE_ANSWERS, spoken_answers=[1])

        assert chain.calls[0]["spoken_note"] == SPOKEN_ANSWERS_NOTE

    @pytest.mark.asyncio
    async def test_a_typed_interview_gets_no_note(self, agent):
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(THREE_ANSWERS)

        assert chain.calls[0]["spoken_note"] == ""
        assert "(spoken)" not in chain.calls[0]["history"]

    @pytest.mark.asyncio
    @pytest.mark.parametrize("numbers", [[0], [4], [-1], [99], []])
    async def test_numbers_that_are_not_answers_are_ignored(self, agent, numbers):
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(THREE_ANSWERS, spoken_answers=numbers)

        assert chain.calls[0]["spoken_note"] == ""
        assert "(spoken)" not in chain.calls[0]["history"]

    @pytest.mark.asyncio
    async def test_scoring_still_works_for_a_spoken_interview(self, agent):
        agent.chain = FakeChain(response=GOOD)

        result = await agent.evaluate_interview(THREE_ANSWERS, spoken_answers=[1])

        assert result["overall_score"] == 5.0
        assert "_parse_error" not in result

    @pytest.mark.asyncio
    async def test_spoken_answers_can_be_any_collection(self, agent):
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(THREE_ANSWERS, spoken_answers=(2,))
        await agent.evaluate_interview(THREE_ANSWERS, spoken_answers=frozenset({2}))

        assert lines(chain.calls[0]) == lines(chain.calls[1])


class TestSpokenNote:
    def test_it_says_what_to_ignore(self):
        assert '"Candidate (spoken)"' in SPOKEN_ANSWERS_NOTE
        for word in ("misheard", "misspelt", "filler", "um, uh"):
            assert word in SPOKEN_ANSWERS_NOTE

    def test_it_tells_the_model_to_judge_content_only(self):
        assert "Do not lower any score" in SPOKEN_ANSWERS_NOTE
        assert "Judge only the content" in SPOKEN_ANSWERS_NOTE

    def test_it_holds_no_number_and_no_timing(self):
        assert not any(ch.isdigit() for ch in SPOKEN_ANSWERS_NOTE)
        for word in ("wpm", "seconds", "per minute", "words a minute"):
            assert word not in SPOKEN_ANSWERS_NOTE

    def test_it_has_no_braces_that_the_template_could_mistake_for_a_field(self):
        assert "{" not in SPOKEN_ANSWERS_NOTE
        assert "}" not in SPOKEN_ANSWERS_NOTE


class TestPromptText:
    """What the model is given, once the template has been filled in."""

    @pytest.mark.asyncio
    async def test_a_typed_interview_gets_the_prompt_it_always_had(self, agent):
        agent.chain = chain = FakeChain(response=GOOD)
        await agent.evaluate_interview(HISTORY, company="Amazon", role="SDE II")

        text = rendered(agent, chain.calls[0])

        assert (
            "Candidate: I fixed a race condition in our queue consumer.\n\nScore"
            in text
        )
        assert "\n\n\n" not in text
        assert "Note:" not in text

    @pytest.mark.asyncio
    async def test_the_note_sits_between_the_transcript_and_the_instructions(
        self, agent
    ):
        agent.chain = chain = FakeChain(response=GOOD)
        await agent.evaluate_interview(THREE_ANSWERS, spoken_answers=[1])

        text = rendered(agent, chain.calls[0])

        transcript = text.index("Candidate: third answer")
        note = text.index("Note: answers marked")
        instructions = text.index("Score the CANDIDATE")
        assert transcript < note < instructions
        assert "Candidate: third answer\n\nNote:" in text
        assert "say.\n\nScore the CANDIDATE" in text
        assert "\n\n\n" not in text

    @pytest.mark.asyncio
    async def test_a_candidate_cannot_fill_the_note_in_with_braces(self, agent):
        agent.chain = chain = FakeChain(response=GOOD)
        history = [
            {"role": "ai", "content": "Q?"},
            {"role": "human", "content": "use {spoken_note} and {history}"},
        ]
        await agent.evaluate_interview(history, spoken_answers=[1])

        text = rendered(agent, chain.calls[0])

        assert "use {spoken_note} and {history}" in text


class TestAnswersAreTheCandidatesMessages:
    @pytest.mark.asyncio
    async def test_a_question_waiting_for_its_answer_is_not_an_answer(self, agent):
        history = [
            {"role": "ai", "content": "Q1?"},
            {"role": "human", "content": "first answer"},
            {"role": "ai", "content": "Q2?"},
        ]
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(history, spoken_answers=[2])

        assert chain.calls[0]["spoken_note"] == ""
        assert "(spoken)" not in chain.calls[0]["history"]

    @pytest.mark.asyncio
    async def test_the_answer_before_it_can_still_be_marked(self, agent):
        history = [
            {"role": "ai", "content": "Q1?"},
            {"role": "human", "content": "first answer"},
            {"role": "ai", "content": "Q2?"},
        ]
        agent.chain = chain = FakeChain(response=GOOD)

        await agent.evaluate_interview(history, spoken_answers=[1, 2])

        assert "Candidate (spoken): first answer" in chain.calls[0]["history"]
        assert chain.calls[0]["spoken_note"] == SPOKEN_ANSWERS_NOTE
