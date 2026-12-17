"""Pydantic request/response schemas — one source of truth for API shapes."""

from datetime import datetime
from typing import Annotated, Any, Dict, List, Literal, Optional
import uuid

from pydantic import BaseModel, EmailStr, Field, field_validator

# ═════════════════════════════════════════════════════════════════════════════
# AUTH
# ═════════════════════════════════════════════════════════════════════════════


class UserCreate(BaseModel):
    email: EmailStr
    password: str
    role: str = "candidate"

    @field_validator("role")
    @classmethod
    def validate_role(cls, v: str) -> str:
        if v not in ("candidate", "recruiter", "admin"):
            raise ValueError("role must be candidate, recruiter, or admin")
        return v

    @field_validator("password")
    @classmethod
    def validate_password(cls, v: str) -> str:
        if len(v) < 8:
            raise ValueError("password must be at least 8 characters")
        return v


class UserLogin(BaseModel):
    email: EmailStr
    password: str


class UserResponse(BaseModel):
    id: uuid.UUID
    email: str
    role: str
    created_at: datetime

    model_config = {"from_attributes": True}


class Token(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str = "bearer"
    role: Optional[str] = None  # set on login so the UI can route by role


class RefreshTokenRequest(BaseModel):
    refresh_token: str


# ═════════════════════════════════════════════════════════════════════════════
# RESUME
# ═════════════════════════════════════════════════════════════════════════════


class ExperienceItem(BaseModel):
    company: Optional[str] = None
    role: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    location: Optional[str] = None
    highlights: List[str] = Field(default_factory=list)


class EducationItem(BaseModel):
    institution: Optional[str] = None
    degree: Optional[str] = None
    field: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    gpa: Optional[str] = None


class ProjectItem(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    tech_stack: List[str] = Field(default_factory=list)
    link: Optional[str] = None


class ParsedResume(BaseModel):
    """The structured JSON we extract from a resume PDF."""

    name: Optional[str] = None
    email: Optional[str] = None
    phone: Optional[str] = None
    location: Optional[str] = None
    linkedin: Optional[str] = None
    github: Optional[str] = None
    summary: Optional[str] = None
    skills: List[str] = Field(default_factory=list)
    experience_years: float = 0
    experience: List[ExperienceItem] = Field(default_factory=list)
    education: List[EducationItem] = Field(default_factory=list)
    projects: List[ProjectItem] = Field(default_factory=list)
    certifications: List[str] = Field(default_factory=list)

    # Populated when LLM parsing failed
    parse_error: bool = Field(default=False, alias="_parse_error")
    error_reason: Optional[str] = Field(default=None, alias="_error_reason")

    model_config = {"populate_by_name": True, "extra": "ignore"}


class ResumeUploadResponse(BaseModel):
    resume_id: str
    parsed_data: dict
    file_path: str
    parse_error: bool = False


class ResumeSummary(BaseModel):
    """Used in list views — trimmed to essentials."""

    resume_id: str
    name: str
    ats_score: Optional[int] = None
    created_at: str


class ResumeDetail(BaseModel):
    resume_id: str
    parsed_data: dict
    file_path: str
    ats_score: Optional[int] = None
    created_at: str


# ═════════════════════════════════════════════════════════════════════════════
# JOB DESCRIPTION
# ═════════════════════════════════════════════════════════════════════════════


class JDCreateRequest(BaseModel):
    """Body for POST /api/candidate/jd — user pastes text or provides title + text."""

    title: str = Field(..., min_length=1, max_length=200)
    raw_text: str = Field(..., min_length=20)


class ParsedJD(BaseModel):
    """Structured JSON we extract from a JD."""

    title: Optional[str] = None
    company: Optional[str] = None
    location: Optional[str] = None
    role_level: Optional[str] = (
        None  # "junior" | "mid" | "senior" | "lead" | "principal"
    )
    employment_type: Optional[str] = None  # "full-time" | "contract" | "internship"
    experience_years_min: Optional[int] = None
    skills_required: List[str] = Field(default_factory=list)
    skills_preferred: List[str] = Field(default_factory=list)
    responsibilities: List[str] = Field(default_factory=list)
    qualifications: List[str] = Field(default_factory=list)

    parse_error: bool = Field(default=False, alias="_parse_error")

    model_config = {"populate_by_name": True, "extra": "ignore"}


class JDUploadResponse(BaseModel):
    jd_id: str
    parsed_data: dict
    parse_error: bool = False


class JDSummary(BaseModel):
    jd_id: str
    title: str
    created_at: str


# ═════════════════════════════════════════════════════════════════════════════
# KNOWLEDGE SOURCES (Phase 7)
# ═════════════════════════════════════════════════════════════════════════════


class SourceItem(BaseModel):
    """One reviewed source behind an answer (a chunk's citation, one per page)."""

    title: str
    url: str = ""
    licence: str = ""
    attribution: str = ""  # the credit line to show next to the link


# ═════════════════════════════════════════════════════════════════════════════
# ATS SCORE / SKILL GAP / ROADMAP
# ═════════════════════════════════════════════════════════════════════════════


class ATSScoreResponse(BaseModel):
    resume_id: str
    jd_id: str
    ats_score: int = Field(..., ge=0, le=100)
    missing_keywords: List[str] = Field(default_factory=list)
    matching_keywords: List[str] = Field(default_factory=list)
    formatting_issues: List[str] = Field(default_factory=list)
    recommendations: List[str] = Field(default_factory=list)
    summary: Optional[str] = None


class SkillGapResponse(BaseModel):
    resume_id: str
    jd_id: str
    missing_skills: List[str] = Field(default_factory=list)
    matching_skills: List[str] = Field(default_factory=list)
    gap_percentage: float = Field(..., ge=0, le=100)


class RoadmapWeek(BaseModel):
    week: int
    topic: str
    tasks: List[str] = Field(default_factory=list)
    resources: List[dict] = Field(default_factory=list)  # {title, url, type}
    estimated_hours: Optional[int] = None


class LearningPlanResponse(BaseModel):
    resume_id: str
    jd_id: str
    target_role: Optional[str] = None
    weeks: List[RoadmapWeek] = Field(default_factory=list)
    summary: Optional[str] = None
    # Reviewed sources the plan was built from. `notice` is set only when none
    # matched, and says that the plan comes from general knowledge.
    sources: List[SourceItem] = Field(default_factory=list)
    notice: Optional[str] = None


# ═════════════════════════════════════════════════════════════════════════════
# INTERVIEW (Phase 4 — placeholders that let routes typecheck now)
# ═════════════════════════════════════════════════════════════════════════════


class InterviewStartRequest(BaseModel):
    company: str = Field(min_length=1, max_length=100)
    role: str = Field(min_length=1, max_length=100)

    @field_validator("company", "role")
    @classmethod
    def _not_blank(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("must not be blank")
        return v


class InterviewStartResponse(BaseModel):
    session_id: str
    question: str
    question_number: int = 1
    max_questions: int = 6
    # Reviewed material the opening question drew on. `notice` is set only when
    # none matched, and says that the question comes from general knowledge.
    sources: List[SourceItem] = Field(default_factory=list)
    notice: Optional[str] = None


class InterviewRespondRequest(BaseModel):
    response: str = Field(min_length=1, max_length=4000)
    # The `clip_id`s that /transcribe gave for the recordings this answer was spoken
    # in. The server looks up the delivery numbers (pace, fillers, pauses) they name.
    # Left out for a typed answer. Ids that are unknown, used or from another
    # interview are ignored, so a stale id never stops an answer from being sent.
    voice_clips: List[Annotated[str, Field(max_length=64)]] = Field(
        default_factory=list, max_length=10
    )


class InterviewRespondResponse(BaseModel):
    question: str
    session_complete: bool = False
    question_number: int = 1
    max_questions: int = 6


class InterviewMessage(BaseModel):
    role: Literal["interviewer", "candidate"]
    content: str


class InterviewSessionResponse(BaseModel):
    """Full session state — lets the chat UI restore after a page refresh."""

    session_id: str
    company: str
    role: str
    messages: List[InterviewMessage] = Field(default_factory=list)
    question_number: int = 1
    max_questions: int = 6
    session_complete: bool = False
    feedback_ready: bool = False
    # What the opening question was based on, saved when the interview started.
    # Empty for sessions created before these were stored.
    sources: List[SourceItem] = Field(default_factory=list)
    notice: Optional[str] = None


class DeliveryNumbers(BaseModel):
    """How one spoken answer, or all of them together, was delivered."""

    words: int
    speaking_seconds: float
    # None when there is too little speech to say (under 10 words or 5 seconds).
    pace_wpm: Optional[int] = None
    # Filler words by name, for example {"um": 3, "you know": 1}. Whisper often leaves
    # "um" and "uh" out, so these counts are a lower bound.
    fillers: Dict[str, int] = Field(default_factory=dict)
    filler_count: int = 0
    filler_per_100: Optional[float] = None
    # Gaps of at least 1.5 seconds between two words.
    long_pauses: int = 0
    longest_pause_seconds: Optional[float] = None


class DeliveryAnswer(DeliveryNumbers):
    # Which answer of the interview this is (1 is the first).
    answer: int


class DeliveryFeedback(BaseModel):
    """Delivery numbers of the spoken answers. They are never part of any score."""

    answers_spoken: int
    answers_total: int
    overall: DeliveryNumbers
    per_answer: List[DeliveryAnswer] = Field(default_factory=list)


class InterviewFeedbackResponse(BaseModel):
    scores: dict
    overall_score: float
    strengths: List[str] = Field(default_factory=list)
    improvements: List[str] = Field(default_factory=list)
    summary: Optional[str] = None
    parse_error: bool = False
    # None when no answer was spoken (or the numbers could not be kept).
    delivery: Optional[DeliveryFeedback] = None


# ═════════════════════════════════════════════════════════════════════════════
# VOICE (Phase 8)
# ═════════════════════════════════════════════════════════════════════════════


class VoiceRemaining(BaseModel):
    """What this user can still use now: the lowest of their own and the
    organisation's room (speech-to-text requests and audio seconds)."""

    requests: int
    seconds: int


class TranscribeResponse(BaseModel):
    """POST /interview/{id}/transcribe: the text of one spoken answer. The candidate
    can edit it before sending it through /respond."""

    text: str
    audio_seconds: Optional[float] = None
    # None when the quota counters could not be read; the text is still valid.
    remaining: Optional[VoiceRemaining] = None
    # Names the delivery numbers (pace, fillers, pauses) the server kept for this
    # recording. Send it back with the answer through /respond. None when there is
    # nothing to keep: no word times, or the store was not available. It carries no
    # numbers itself, and an answer without it is simply not measured.
    clip_id: Optional[str] = None


class SpeakRequest(BaseModel):
    """POST /interview/{id}/speak: which interviewer question to read aloud.

    The body is optional and carries no text: the server reads the question from the
    caller's own interview, so this endpoint cannot be used to speak arbitrary text.
    """

    # Position of the question in the session's `messages` list (the list that
    # GET /interview/{id} returns). It must be an interviewer message. Left out, the
    # latest interviewer question is read.
    message_index: Optional[int] = Field(default=None, ge=0, le=99, strict=True)


class VoiceErrorDetail(BaseModel):
    """The `detail` of every failed voice call (it is an object here, not a string)."""

    code: str
    message: str
    # Seconds until the call could work again; set only when it is known.
    retry_after: Optional[int] = None


class VoiceErrorResponse(BaseModel):
    detail: VoiceErrorDetail


class VoiceConsentStatus(BaseModel):
    """Where this candidate's agreement to record their voice stands (Task 12)."""

    # True only for an agreement to the text in force now.
    given: bool
    # The version of the consent text in force now. POST /voice/consent must send the
    # version the candidate was shown.
    version: str
    # When the agreement was given (UTC, ISO 8601, ending in Z); null when not given.
    accepted_at: Optional[str] = None
    # True when the candidate agreed to an older text, so the app asks again and can
    # say that the text has changed.
    outdated: bool = False


class VoiceConsentRequest(BaseModel):
    """POST /voice/consent: agree to the text of this version."""

    version: str = Field(min_length=1, max_length=64)


class VoiceConfigResponse(BaseModel):
    """GET /voice/config: what the app needs to know before it uses voice.

    The settings that the browser must follow, and where this candidate's consent
    stands. Nothing here is secret: no keys, no quota numbers, no counters. `consent` is
    the only part that depends on the user.
    """

    # False when the server switched voice off (VOICE_ENABLED): the app hides the
    # voice controls. Answers can still be typed.
    enabled: bool
    # Which voice reads the interviewer's questions: "browser" is the browser's own
    # voice (no server call); "orpheus" is the clip from POST /interview/{id}/speak.
    tts_provider: Literal["browser", "orpheus"]
    # The longest recording /transcribe accepts, so the recorder stops in time.
    max_recording_seconds: int
    # Whether the candidate has agreed to record their voice. Without it /transcribe
    # answers 403 consent_required, so the app asks before it shows the microphone.
    consent: VoiceConsentStatus


# ═════════════════════════════════════════════════════════════════════════════
# RECRUITER
# ═════════════════════════════════════════════════════════════════════════════


class RankCandidatesRequest(BaseModel):
    """Optional body for POST /api/recruiter/jd/{jd_id}/rank-candidates."""

    top_n: Optional[int] = Field(default=None, ge=1, le=100)


class CandidateRankingItem(BaseModel):
    """One scored candidate. `rank` and the scores are None when not scorable."""

    rank: Optional[int] = None
    candidate_id: str
    resume_id: Optional[str] = None
    name: Optional[str] = None
    match_score: Optional[float] = None
    skill_match: Optional[float] = None
    experience_match: Optional[float] = None
    semantic_match: Optional[float] = None
    semantic_available: bool = False
    matching_skills: List[str] = Field(default_factory=list)
    missing_skills: List[str] = Field(default_factory=list)
    matching_preferred: List[str] = Field(default_factory=list)
    summary: Optional[str] = None
    interview_score: Optional[float] = None


class CandidateRankingResponse(BaseModel):
    jd_id: str
    jd_title: Optional[str] = None
    total_candidates: int = 0
    ranked_candidates: List[CandidateRankingItem] = Field(default_factory=list)


class RecruiterQuestion(BaseModel):
    question: str
    category: str
    difficulty: str
    rationale: Optional[str] = None


class RecruiterQuestionsResponse(BaseModel):
    jd_id: str
    candidate_id: str
    questions: List[RecruiterQuestion] = Field(default_factory=list)
    parse_error: bool = False


class HiringRecommendationResponse(BaseModel):
    jd_id: str
    candidate_id: str
    recommendation: Literal["HIRE", "CONSIDER", "REJECT"]
    confidence: int = Field(ge=0, le=100)
    combined_score: Optional[float] = None
    match_score: Optional[float] = None
    interview_score: Optional[float] = None
    flags: List[str] = Field(default_factory=list)
    reasoning: str = ""
    strengths: List[str] = Field(default_factory=list)
    risks: List[str] = Field(default_factory=list)
    reasoning_source: Literal["llm", "template"] = "template"


# ═════════════════════════════════════════════════════════════════════════════
# GENERIC
# ═════════════════════════════════════════════════════════════════════════════


class MessageResponse(BaseModel):
    message: str
    data: Optional[Any] = None
