import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

const {outputText} = ts.transpileModule(fs.readFileSync("src/features/covers/coverReadiness.ts", "utf8"), {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}
});
const exports = {};
new Function("exports",outputText)(exports);
const {coverPresentation, confirmCoverReady, decodeCurrentCover} = exports;

test("initial artwork fades and metadata refresh does not hide decoded art", () => {
  assert.deepEqual(coverPresentation(null,"a","/full.jpg",{}), {imageReady:false, previousSrc:"", showsArt:false, instant:false});
  const loaded = confirmCoverReady(null,"a","/full.jpg",{});
  assert.equal(loaded.instant,false);
  assert.deepEqual(coverPresentation(loaded,"a","/full.jpg",{}), {imageReady:true, previousSrc:"", showsArt:true, instant:false});
  assert.equal(confirmCoverReady(loaded,"a","/full.jpg",{}), loaded);
});

test("same-song artwork remains visible until a replacement decodes", () => {
  const loaded = confirmCoverReady(null,"a","/full.jpg",{});
  assert.deepEqual(coverPresentation(loaded,"a","/small.jpg",{}), {imageReady:false, previousSrc:"/full.jpg", showsArt:true, instant:false});
  const replacement = confirmCoverReady(loaded,"a","/small.jpg",{});
  assert.deepEqual(coverPresentation(replacement,"a","/small.jpg",{}), {imageReady:true, previousSrc:"", showsArt:true, instant:true});
  assert.equal(coverPresentation(replacement,"a","/new.jpg",{"/small.jpg":true}).showsArt,false);
  assert.equal(coverPresentation(replacement,"a","",{}).showsArt,false,"removing artwork must display the placeholder");
});

test("recycled rows cannot inherit old art or its instant transition, even when URLs match", () => {
  const old = confirmCoverReady(null,"a","/a.jpg",{});
  const loaded = confirmCoverReady(old,"a","/shared.jpg",{});
  for (const source of ["/shared.jpg", "/b.jpg"]) {
    assert.equal(coverPresentation(loaded,"b",source,{}).showsArt,false);
    assert.equal(confirmCoverReady(loaded,"b",source,{}).instant,false);
  }
});

test("decode completion checks the currently owned image, and errors let the fallback run", async () => {
  let release;
  const gate = new Promise(resolve => {release=resolve;});
  let current=true;
  const pending = decodeCurrentCover({complete:true,naturalWidth:500,decode:()=>gate},()=>current);
  current=false;
  release();
  assert.equal(await pending,"stale");
  assert.equal(await decodeCurrentCover({complete:true,naturalWidth:100,decode:async()=>{}},()=>true),"ready");
  assert.equal(await decodeCurrentCover({complete:true,naturalWidth:100,decode:async()=>{throw Error("decode");}},()=>true),"failed");
  assert.equal(await decodeCurrentCover({complete:true,naturalWidth:0},()=>true),"failed");
});
