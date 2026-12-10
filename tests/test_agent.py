"""The agent loop against a scripted model and a fake Firecrawl MCP: no network, no credits."""

from __future__ import annotations

import asyncio
import copy
import json
from types import SimpleNamespace
from typing import Any, Self

import pytest
from conftest import EAN, OFFICIAL_URL, definition, make_result

from brickfill import agent as agent_module
from brickfill.agent import CatalogResearchAgent
from brickfill.prompt import ALREADY_EXTRACTED
from brickfill.research import FIRECRAWL_SEARCH, DiscoveryReport

PAGE = json.dumps({"content": [{"text": json.dumps({"markdown": "Acme X100. Material: Steel. Power: 750 W"})}]})
TOOLS = [
    {"type": "function", "function": {"name": "firecrawl_scrape", "parameters": {"properties": {"url": {}}}}},
    {"type": "function", "function": {"name": "firecrawl_search", "parameters": {"properties": {"query": {}}}}},
]


class FakeMCP:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None

    async def openai_tools(self) -> list[dict[str, Any]]:
        return TOOLS

    async def call(self, name: str, arguments: dict[str, Any]) -> str:
        self.calls.append((name, arguments))
        return PAGE


class Message:
    def __init__(self, content: str | None = None, tool_calls: list[dict[str, Any]] | None = None) -> None:
        self.content = content
        self._calls = tool_calls or []
        self.tool_calls = [
            SimpleNamespace(id=call["id"], function=SimpleNamespace(**call["function"])) for call in self._calls
        ] or None

    def model_dump(self, **_kwargs: Any) -> dict[str, Any]:
        message: dict[str, Any] = {"role": "assistant", "content": self.content}
        if self._calls:
            message["tool_calls"] = self._calls
        return message


def scrape_call(url: str, call_id: str = "call_1") -> Message:
    arguments = json.dumps({"url": url})
    return Message(
        tool_calls=[
            {"id": call_id, "type": "function", "function": {"name": "firecrawl_scrape", "arguments": arguments}}
        ]
    )


class ScriptedModel:
    """``openai`` client stand-in: answers the scripted messages in order and records every request."""

    def __init__(self, answers: list[Message]) -> None:
        self.answers = list(answers)
        self.requests: list[dict[str, Any]] = []
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    def create(self, **arguments: Any) -> Any:
        self.requests.append(copy.deepcopy(arguments))
        usage = SimpleNamespace(
            prompt_tokens=1000, completion_tokens=100, cache_read_input_tokens=600, cache_creation_input_tokens=50
        )
        return SimpleNamespace(
            choices=[SimpleNamespace(message=self.answers.pop(0), finish_reason="stop")], usage=usage
        )


def answer(**overrides: Any) -> Message:
    document = make_result(**overrides).model_dump(mode="json", exclude={"research_trace"})
    return Message(json.dumps(document))


@pytest.fixture
def run(monkeypatch, seed):
    mcp = FakeMCP()

    async def discover(*_args: Any, **_kwargs: Any) -> DiscoveryReport:
        return DiscoveryReport(
            queries=[EAN], responses=["results"], candidate_urls=[OFFICIAL_URL], provider=FIRECRAWL_SEARCH
        )

    monkeypatch.setattr(agent_module, "FirecrawlMCPClient", lambda *_args: mcp)
    monkeypatch.setattr(agent_module, "discover_sources_firecrawl", discover)

    def run(answers: list[Message], definitions=(), structured: bool = False, rules=None, native=None):
        if native is not None:
            # use_native_web_search: the discovery is real code over the fake system.ai.web_search session
            monkeypatch.undo()
            monkeypatch.setattr(agent_module, "FirecrawlMCPClient", lambda *_args: mcp)

            class Session:
                TOOL = "web_search"

                def __new__(cls, _workspace):
                    return native

            monkeypatch.setattr(agent_module, "NativeWebSearch", Session)
        agent = CatalogResearchAgent.__new__(CatalogResearchAgent)
        agent.__dict__.update(
            model_endpoint="databricks-claude-sonnet-5-5",
            mcp_url="https://mcp.example.com",
            api_key="key",
            max_steps=3,
            max_json_repairs=2,
            max_output_tokens=32000,
            max_prefetch_urls=5,
            capture_collector=None,
            use_native_web_search=native is not None,
            send_temperature=True,
            structured_output=structured,
            openai=ScriptedModel(answers),
        )
        agent.workspace = None
        arguments = (seed, list(definitions)) if rules is None else (seed, list(definitions), rules)
        result = asyncio.run(agent.enrich(*arguments))
        return result, agent.openai.requests, mcp.calls

    return run


def test_scrape_deduplication_and_cached_final_answer(run):
    result, requests, mcp_calls = run([scrape_call(OFFICIAL_URL), answer()], structured=True)

    # the prefetch scraped the page once; the model's second scrape of it is answered from the history
    assert [name for name, _ in mcp_calls] == ["firecrawl_scrape"]
    tool_result = requests[1]["messages"][-1]
    assert tool_result["role"] == "tool" and ALREADY_EXTRACTED in tool_result["content"][0]["text"]

    # the final answer keeps the tools declared, so it reads the prompt cache of the research
    assert all("tools" in request and "response_format" not in request for request in requests)
    trace = result.research_trace
    assert (trace.model_calls, trace.json_repairs, trace.structured_output) == (2, 0, True)
    assert (trace.input_tokens, trace.cached_input_tokens, trace.cache_write_input_tokens) == (2000, 1200, 100)


def test_repair_is_constrained_to_the_schema(run):
    result, requests, _ = run([Message('{"ean": "truncated'), answer()], structured=True)
    repair = requests[1]
    assert "tools" not in repair and repair["response_format"]["json_schema"]["strict"] is True
    assert result.research_trace.json_repairs == 1

    _result, requests, _ = run([Message('{"ean": "truncated'), answer()], structured=False)
    assert "tools" in requests[1] and "response_format" not in requests[1]


def test_moving_cache_breakpoint_does_not_pile_up(run):
    _result, requests, _ = run([scrape_call("https://shop.example.net/p/x100"), answer()])
    first, second = requests
    assert len(first["messages"]) == 2  # system + user (which carries its own breakpoint)
    marked = [message for message in second["messages"] if isinstance(message.get("content"), list)]
    assert [message["role"] for message in marked] == ["user", "tool"]
    assert all(part.get("cache_control") for message in marked for part in message["content"])


def test_evidence_follow_up_links_candidates_without_facts(run):
    material = definition("5", "Material", required=True)
    follow_up = Message(
        json.dumps(
            {
                "facts": [
                    {
                        "name": "Material",
                        "value": "Steel",
                        "confidence": 0.9,
                        "evidence": [{"url": OFFICIAL_URL, "source_tier": "official", "excerpt": "Material: Steel"}],
                    }
                ]
            }
        )
    )
    first = answer(attributes=[{"code": "5", "candidate_value": "Steel"}])
    result, requests, mcp_calls = run([first, follow_up], definitions=[material])

    attribute = next(item for item in result.attributes if item.code == "5")
    assert attribute.value == "Steel"
    assert [str(url) for url in attribute.evidence_urls] == [OFFICIAL_URL]
    assert result.research_trace.follow_up_facts == 1
    assert len(mcp_calls) == 1  # no Firecrawl call for the follow-up
    assert "Material (code 5)" in requests[1]["messages"][-1]["content"][0]["text"]


def test_follow_up_failure_keeps_the_answer(run):
    first = answer(attributes=[{"code": "5", "candidate_value": "Steel"}])
    result, _requests, _ = run([first, Message("no JSON here")], definitions=[definition("5", "Material")])
    assert next(item for item in result.attributes if item.code == "5").rejection_code == "NO_EVIDENCE_FOR_CANDIDATE"
    assert result.research_trace.follow_up_facts == 0


def test_tool_calls_past_the_limit_are_refused(run):
    urls = [f"https://shop.example.net/p/{index}" for index in range(4)]
    answers = [scrape_call(url, f"call_{index}") for index, url in enumerate(urls)] + [answer()]
    result, requests, mcp_calls = run(answers)
    assert len(mcp_calls) == 1 + 3  # prefetch + max_steps scrapes; the fourth is refused
    assert "Limit of 3 extraction rounds" in requests[-1]["messages"][-1]["content"][0]["text"]
    assert result.research_trace.tool_steps == 4


def test_title_formula_of_a_category_template_reaches_the_model(run):
    from brickfill.content.loader import effective_rules

    rules = effective_rules(
        overrides={
            "title_order": ["product_type", "brand", "model", "Speed", "Temperature", "Power", "color", "Voltage"],
            "fact_sheet_layout": [{"section": "key_features", "fields": ["Power", "Speeds"]}],
        },
        agent_instructions="Always mention the warranty.",
        agent_instructions_version=3,
    )
    _result, requests, _calls = run([answer()], rules=rules)
    sent = " ".join(json.dumps(requests[0], ensure_ascii=False).replace(chr(92) + chr(34), chr(34)).split())
    assert "product type, brand, model, Speed, Temperature, Power, color, Voltage" in sent
    assert "leave out every part without one" in sent
    assert '"Key Features" (Power, Speeds)' in sent and "Use no other section" in sent
    assert "Always mention the warranty." in sent and "(version 3)" in sent


class FakeNativeSearch:
    """``system.ai.web_search`` session stand-in."""

    TOOL = "web_search"

    def __init__(self, fail: bool = False) -> None:
        self.queries: list[str] = []
        self.fail = fail

    async def __aenter__(self) -> Self:
        if self.fail:
            raise RuntimeError("Managed Web Search is not enabled")
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None

    async def search(self, query: str) -> str:
        self.queries.append(query)
        return f"Result for {query}: {OFFICIAL_URL}"


def web_search_call(query: str) -> Message:
    arguments = json.dumps({"query": query})
    return Message(
        tool_calls=[{"id": "call_s", "type": "function", "function": {"name": "web_search", "arguments": arguments}}]
    )


def test_native_mode_searches_only_with_system_ai_web_search(run):
    native = FakeNativeSearch()
    result, requests, mcp_calls = run([web_search_call("acme x100 manual"), answer()], native=native)

    # two discovery queries plus the model's own: all on system.ai.web_search, none on Firecrawl search
    assert len(native.queries) == 3 and native.queries[-1] == "acme x100 manual"
    assert "firecrawl_search" not in [name for name, _ in mcp_calls]
    offered = [tool["function"]["name"] for tool in requests[0]["tools"]]
    assert offered == ["firecrawl_scrape", "web_search"]
    trace = result.research_trace
    assert (trace.discovery_provider, trace.web_searches, trace.firecrawl_searches) == (
        "system.ai.web_search",
        3,
        0,
    )


def test_native_mode_never_falls_back_to_firecrawl_search(run):
    result, requests, mcp_calls = run([answer()], native=FakeNativeSearch(fail=True))

    assert "firecrawl_search" not in [name for name, _ in mcp_calls]
    assert [tool["function"]["name"] for tool in requests[0]["tools"]] == ["firecrawl_scrape"]
    assert "Managed Web Search is not enabled" in (result.research_trace.discovery_error or "")
    assert result.research_trace.firecrawl_searches == 0
