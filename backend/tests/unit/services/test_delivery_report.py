"""Unit tests for delivery_report: the per-answer entries and the report that the
feedback shows. Pure functions, so there are no fakes here."""

import pytest

from app.services.delivery_metrics import DeliveryMetrics, combine
from app.services.delivery_report import answer_entry, build_report, read_entries


def spoken(words=120, seconds=48.0, fillers=None, pauses=2, longest=2.4):
    return DeliveryMetrics(
        words=words,
        speaking_seconds=seconds,
        fillers={"um": 3, "uh": 1} if fillers is None else fillers,
        long_pauses=pauses,
        longest_pause_seconds=longest,
    )


def entry(answer, **changes):
    return answer_entry(answer, spoken(**changes))


class TestAnswerEntry:
    def test_it_is_the_answer_number_and_the_numbers(self):
        metrics = spoken()

        assert answer_entry(3, metrics) == {"answer": 3, **metrics.to_dict()}

    def test_it_can_be_read_back(self):
        metrics = spoken(words=87, seconds=31.4, fillers={"you know": 2})

        assert read_entries([answer_entry(2, metrics)]) == [(2, metrics)]

    def test_it_holds_numbers_and_filler_names_only(self):
        stored = entry(1)

        for key, value in stored.items():
            if key == "fillers":
                assert all(isinstance(n, int) for n in value.values())
            else:
                assert value is None or isinstance(value, (int, float))


class TestReadEntries:
    def test_entries_come_back_in_answer_order(self):
        stored = [entry(3, words=30), entry(1, words=10), entry(2, words=20)]

        assert [(n, m.words) for n, m in read_entries(stored)] == [
            (1, 10),
            (2, 20),
            (3, 30),
        ]

    @pytest.mark.parametrize("stored", [None, {}, "text", 7, (entry(1),), set()])
    def test_what_is_not_a_list_gives_nothing(self, stored):
        assert read_entries(stored) == []

    def test_an_empty_list_gives_nothing(self):
        assert read_entries([]) == []

    @pytest.mark.parametrize("answer", [0, -1, 1.5, "1", None, True, [1], {}])
    def test_an_answer_number_that_is_not_a_whole_number_from_one_is_skipped(
        self, answer
    ):
        bad = {**entry(1), "answer": answer}

        assert read_entries([bad, entry(2)]) == [(2, spoken())]

    def test_an_entry_without_an_answer_number_is_skipped(self):
        bad = entry(1)
        del bad["answer"]

        assert read_entries([bad]) == []

    @pytest.mark.parametrize("bad", [None, 5, "x", ["answer"], ("a",)])
    def test_something_that_is_not_an_entry_is_skipped(self, bad):
        assert read_entries([bad, entry(1)]) == [(1, spoken())]

    def test_numbers_that_make_no_sense_are_skipped(self):
        bad = {**entry(1), "words": -4}
        unknown_filler = {**entry(2), "fillers": {"hello": 3}}

        assert read_entries([bad, unknown_filler, entry(3)]) == [(3, spoken())]

    def test_an_entry_with_no_words_is_skipped(self):
        empty = {"answer": 1, **DeliveryMetrics().to_dict()}

        assert read_entries([empty, entry(2)]) == [(2, spoken())]

    def test_the_first_entry_for_an_answer_wins(self):
        stored = [entry(2, words=20), entry(2, words=99)]

        assert [(n, m.words) for n, m in read_entries(stored)] == [(2, 20)]

    def test_answers_after_the_last_one_are_skipped_when_the_total_is_given(self):
        stored = [entry(1), entry(3), entry(4)]

        assert [n for n, _ in read_entries(stored, answers_total=3)] == [1, 3]

    def test_every_answer_up_to_the_total_is_kept(self):
        assert [n for n, _ in read_entries([entry(6)], answers_total=6)] == [6]

    def test_without_a_total_no_answer_is_too_high(self):
        assert [n for n, _ in read_entries([entry(40)])] == [40]


class TestBuildReport:
    def test_nothing_spoken_gives_none(self):
        assert build_report([], 3) is None
        assert build_report(None, 3) is None

    def test_only_unusable_entries_give_none(self):
        assert build_report([{"answer": 1}, "x", None], 3) is None

    def test_the_report_counts_spoken_and_all_answers(self):
        report = build_report([entry(1), entry(3)], 5)

        assert report["answers_spoken"] == 2
        assert report["answers_total"] == 5

    def test_each_spoken_answer_is_listed_in_order(self):
        report = build_report([entry(3, words=30), entry(1, words=10)], 4)

        assert [(a["answer"], a["words"]) for a in report["per_answer"]] == [
            (1, 10),
            (3, 30),
        ]

    def test_the_overall_numbers_add_the_answers_together(self):
        first = spoken(
            words=100, seconds=40.0, fillers={"um": 2}, pauses=1, longest=2.0
        )
        second = spoken(
            words=50, seconds=20.0, fillers={"um": 1, "uh": 2}, pauses=3, longest=3.5
        )
        stored = [answer_entry(1, first), answer_entry(2, second)]

        overall = build_report(stored, 2)["overall"]

        assert overall == combine([first, second]).to_dict()
        assert overall["words"] == 150
        assert overall["speaking_seconds"] == 60.0
        assert overall["fillers"] == {"um": 3, "uh": 2}
        assert overall["long_pauses"] == 4
        assert overall["longest_pause_seconds"] == 3.5

    def test_pace_is_worked_out_from_the_totals_not_averaged(self):
        fast_short = spoken(words=30, seconds=10.0, fillers={}, pauses=0, longest=None)
        slow_long = spoken(words=100, seconds=100.0, fillers={}, pauses=0, longest=None)
        stored = [answer_entry(1, fast_short), answer_entry(2, slow_long)]

        overall = build_report(stored, 2)["overall"]

        assert overall["pace_wpm"] == round(130 * 60 / 110)  # not (180 + 60) / 2

    def test_answers_after_the_last_one_are_not_in_the_report(self):
        report = build_report([entry(1), entry(9)], 2)

        assert report["answers_spoken"] == 1
        assert [a["answer"] for a in report["per_answer"]] == [1]

    def test_a_damaged_entry_does_not_hide_the_good_ones(self):
        report = build_report([{"answer": 1, "words": "many"}, entry(2)], 2)

        assert [a["answer"] for a in report["per_answer"]] == [2]

    def test_one_answer_is_enough(self):
        report = build_report([entry(1)], 1)

        assert report["answers_spoken"] == 1
        assert report["overall"]["words"] == 120

    def test_the_report_has_exactly_these_fields(self):
        report = build_report([entry(1)], 1)

        assert set(report) == {
            "answers_spoken",
            "answers_total",
            "overall",
            "per_answer",
        }
        assert "answer" not in report["overall"]
        assert report["per_answer"][0]["answer"] == 1
