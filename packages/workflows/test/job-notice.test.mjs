import assert from "node:assert/strict";
import test from "node:test";
import { repeatedNoticeDraft } from "../../../dist/packages/workflows/src/context.js";

const notice = "changelog.html is done — 761 bytes, dated entry about the rabbit picture, verified locally. Not published yet.";
const duplicate = text => text + "\n\n" + text;
const lookup = (text, name = "read_job_history", isError = false) => [[
  {role:"model",assistant:{content:[{type:"text",text},{type:"toolCall",name}]}},
  {role:"tool",name,isError,content:"fixture receipt"},
]];

test("collapse the duplicated final job notice corroborated by its prior lookup", () => {
  assert.equal(repeatedNoticeDraft(duplicate(notice),lookup(notice)),notice);
  assert.equal(repeatedNoticeDraft(duplicate(notice).replaceAll("\n","\r\n"),lookup(notice,"job_status")),notice);
});

test("keep prose without a matching successful lookup, different paragraphs, refrains and code", () => {
  assert.equal(repeatedNoticeDraft(duplicate(notice),[]),undefined);
  assert.equal(repeatedNoticeDraft(duplicate(notice),lookup("Some other draft.")),undefined);
  assert.equal(repeatedNoticeDraft(duplicate(notice),lookup(notice,"shell")),undefined);
  assert.equal(repeatedNoticeDraft(duplicate(notice),lookup(notice,"read_job_history",true)),undefined);
  assert.equal(repeatedNoticeDraft(notice+"\n\nHere's the URL.",lookup(notice)),undefined);
  for (const text of ["again!", "Still here. Still here.", notice+"\nAnd then again.", "```text\n"+notice+"\n```", "- "+notice])
    assert.equal(repeatedNoticeDraft(duplicate(text),lookup(text)),undefined);
});
