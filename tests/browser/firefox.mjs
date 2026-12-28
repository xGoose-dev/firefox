import {Builder, By, Key, until} from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';
import {createServer} from 'node:http';
import {resolve} from 'node:path';
import {existsSync} from 'node:fs';
import {mkdir, writeFile, rm, readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {reviewRecovery} from './review-recovery-firefox.mjs';
import {networkCompatibility} from './network-compatibility-firefox.mjs';
const requests=[];
let contextFixture=null;
let continueMarkdown, finishMarkdown;
const server=createServer(async(req,res)=>{
 if(req.url.includes('/chat/completions')){
  let data='';for await(const b of req)data+=b;requests.push(JSON.parse(data));
  const body=requests.at(-1);
  if(body.model==='gpt-6-luna'&&(body.max_tokens!==undefined||!body.max_completion_tokens||body.reasoning_effort!=='none')){
   res.writeHead(400,{'content-type':'application/json'});
   res.end(JSON.stringify({error:{message:"Use max_completion_tokens and reasoning_effort none for Luna tool calls.",code:'unsupported_parameter'}}));return;
  }
  if(contextFixture){
   const request=requests.at(-1),summary=data.includes('Summarize this browser-agent history');
   if(summary)contextFixture.summaries++;
   else contextFixture.normal++;
   if(!summary&&contextFixture.reject&&contextFixture.normal===1){
    res.writeHead(400,{'content-type':'application/json','x-xgoose-context-target-tokens':'32000'});
    res.end(JSON.stringify({error:{code:'context_length_exceeded',message:'Maximum context length exceeded. Compact and retry.'}}));return;
   }
   if(!summary)contextFixture.sent=request;
   const text=summary?'Earlier evidence summarized. Preserve FINAL_GOAL. Never replay completed actions.':`Context fixture ${contextFixture.name} completed.`;
   const frame=(delta,finish=null)=>'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:finish}]})+'\n\n';
   res.writeHead(200,{'content-type':'text/event-stream'});
   res.end(frame({role:'assistant',content:text})+frame({},'stop')+'data: [DONE]\n\n');return;
  }
  const i=requests.length;
  const delta=i===1?{tool_calls:[{index:0,id:'read-fixture',type:'function',function:{name:'read_page',arguments:JSON.stringify({format:'text'})}}]}:{content:'Firefox research complete. The page explains how xgoose brings AI research, website skills and images into your current tab. Your provider stays under your control. [Read the source]('+base+'/article)'};
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish=null)=>'data: '+JSON.stringify({id:'fixture-'+i,object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason:finish}]})+'\n\n';
  if (i === 2) {
   res.write(frame({role:'assistant',content:'## Live research\n\n- **Fixture**\n\nAllow User Scripts for custom JavaScript.\n\nSee [the source'}));
   continueMarkdown = () => res.write(frame({content:`](${base}/article)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n\`\`\`js\nconst value = 2;`}));
   finishMarkdown = () => res.end(frame({content:`\n\`\`\`\n\n${delta.content}`})+frame({},'stop')+'data: [DONE]\n\n');
   return;
  }
  res.write(frame({role:'assistant',...delta}));res.write(frame({},i===1?'tool_calls':'stop'));res.end('data: [DONE]\n\n');return;
 }
 res.setHeader('content-type','text/html; charset=utf-8');
 res.end('<!doctype html><html lang="en"><head><title>xgoose · Firefox research</title><style>body{font:18px/1.7 system-ui;background:#faf8f4;color:#223030;max-width:720px;margin:70px 8vw}small{color:#697b68}h1{font-size:48px;line-height:1.12}p{max-width:580px}.tag{border:1px solid #bbc8b3;border-radius:24px;padding:6px 16px;display:inline-block}</style></head><body><small>XGOOSE · PRODUCT NOTES</small><h1>Research the web.<br>Keep your place.</h1><p>xgoose brings AI research, website skills and images into your current tab. Ask about the page, explore its sources, and keep your provider under your control.</p><p>Built-in skills work immediately. Community scripts are optional and need your explicit permission.</p><p class="tag">Firefox edition</p><p><small>Local demonstration used for automated extension testing.</small></p></body></html>');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
await mkdir('artifacts/firefox-e2e',{recursive:true});
await rm('artifacts/firefox-e2e/report.json',{force:true});
const sharePng=resolve('artifacts/firefox-e2e/xgoose-share.png');
await rm(sharePng,{force:true});
const binary=process.env.FIREFOX_BINARY||(existsSync('artifacts/firefox-runtime/Firefox.app')?resolve('artifacts/firefox-runtime/Firefox.app/Contents/MacOS/firefox'):undefined);
const options=new firefox.Options().addArguments('-headless');if(binary)options.setBinary(binary);
options.setPreference('extensions.webextensions.warnings-as-errors',false);
options.setPreference('browser.download.folderList',2);
options.setPreference('browser.download.dir',resolve('artifacts/firefox-e2e'));
options.setPreference('browser.download.alwaysOpenPanel',false);
options.setPreference('dom.events.testing.asyncClipboard',true);
let driver;
try{
 execFileSync('python3',['-c',`from pathlib import Path\nimport zipfile\nr=Path('apps/firefox/dist')\nwith zipfile.ZipFile('artifacts/firefox-test.zip','w',zipfile.ZIP_DEFLATED) as z:\n for p in r.rglob('*'):\n  if p.is_file(): z.write(p,p.relative_to(r))`]);
 driver=await new Builder().forBrowser('firefox').setFirefoxOptions(options).setFirefoxService(new firefox.ServiceBuilder().addArguments('--allow-system-access')).build();
 await driver.manage().window().setRect({width:1440,height:1050});
 await driver.manage().setTimeouts({script:30000,pageLoad:30000});
 const version=(await driver.getCapabilities()).get('browserVersion');
 const addon=await driver.installAddon(resolve('artifacts/firefox-test.zip'),true);console.log('Installed',addon,'on Firefox',version);
 let origin,extensionHandle;
 await driver.wait(async()=>{
  for(const h of await driver.getAllWindowHandles()) {await driver.switchTo().window(h);const url=await driver.getCurrentUrl();if(url.startsWith('moz-extension://')){origin=url.match(/^moz-extension:\/\/[^/]+/)[0];extensionHandle=h;return true;}}
  return false;
 },20000,'onboarding did not open');
 await driver.switchTo().window(extensionHandle);
 await driver.executeScript("location.href=arguments[0]",origin+'/options.html');
 await driver.wait(until.elementLocated(By.id('provider')),10000);
 const initial=await driver.executeAsyncScript(`const done=arguments[arguments.length-1]; Promise.all([browser.permissions.contains({permissions:['userScripts']}),browser.storage.local.get('xgoose.settings')]).then(([permission,data])=>done({permission,settings:data['xgoose.settings']}));`);
 assert.equal(initial.permission,false);
 await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.storage.local.set({'xgoose.settings':{provider:'openai-compat',apiKeys:{'openai-compat':'synthetic-test'},baseUrls:{'openai-compat':arguments[0]},model:'gpt-6-luna',thinking:true,analyticsEnabled:false,launcherVisibility:'always',language:'en'}}).then(()=>done(true),e=>done({error:e.message}));`,base);
 const skills=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.runtime.sendMessage({kind:'sw:list_skills'}).then(done,e=>done({error:e.message}));`);assert.equal(skills.length,JSON.parse(await readFile(resolve("apps/firefox/dist/skills/registry.json"),"utf8")).length);for(const name of ['amazon','reddit','tieba','wikipedia','douban','weread','bilibili','google-flights','google-hotels'])assert.ok(skills.some(s=>s.name===name),name);
 await writeFile('artifacts/firefox-e2e/options.png',await driver.takeScreenshot(),'base64');
 await driver.executeScript("location.href=arguments[0]",origin+'/onboarding.html');
 await driver.wait(until.elementLocated(By.id('connectionState')),10000);
 await driver.wait(async()=>driver.findElement(By.id('connectionState')).getText().then(t=>t.includes('Your own provider is configured')),10000);
 assert.equal(await driver.findElement(By.id('permissionStep')).getAttribute('open'),null);
 await writeFile('artifacts/firefox-e2e/onboarding.png',await driver.takeScreenshot(),'base64');
 await driver.findElement(By.css('#answerLanguage option[value="zh-CN"]')).click();
 await driver.wait(async()=>driver.executeScript("return document.documentElement.lang==='zh-CN'"),10000,'onboarding language did not translate immediately');
 const chosen=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.storage.local.get('xgoose.settings').then(data=>done(data['xgoose.settings']));`);
 assert.equal(chosen.language,'zh-CN');assert.equal(chosen.answerLanguage,'zh-CN');assert.equal(chosen.apiKeys['openai-compat'],'synthetic-test');
 assert.equal(await driver.findElement(By.css('label[for="answerLanguage"]')).getText(),'界面和回答语言');
 await writeFile('artifacts/firefox-e2e/onboarding-language-zh.png',await driver.takeScreenshot(),'base64');
 await driver.findElement(By.css('#answerLanguage option[value="auto"]')).click();
 await driver.wait(async()=>driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.storage.local.get('xgoose.settings').then(data=>done(data['xgoose.settings'].language==='auto'&&data['xgoose.settings'].answerLanguage==='auto'));`),10000);
 await driver.findElement(By.css('#answerLanguage option[value="en"]')).click();
 await driver.wait(async()=>driver.executeScript("return document.documentElement.lang==='en'"),10000);

 await driver.manage().window().setRect({width:390,height:844});
 await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.storage.local.get('xgoose.settings').then(d=>browser.storage.local.set({'xgoose.settings':{...d['xgoose.settings'],language:'zh-CN'}})).then(()=>done(true));`);
 await driver.wait(async()=>driver.findElement(By.id('accountStepTitle')).getText().then(t=>t==='连接你的 AI'),10000);
 assert.equal(await driver.executeScript('return document.documentElement.scrollWidth<=innerWidth'),true,'mobile onboarding overflows');
 await writeFile('artifacts/firefox-e2e/onboarding-zh-mobile.png',await driver.takeScreenshot(),'base64');
 await driver.manage().window().setRect({width:1440,height:1050});
 await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.storage.local.get('xgoose.settings').then(d=>browser.storage.local.set({'xgoose.settings':{...d['xgoose.settings'],language:'en'}})).then(()=>done(true));`);
 console.log('onboarding: account-free BYOK, optional scripts, Chinese and mobile layout passed');
 await driver.switchTo().newWindow('tab');
 await driver.get(base+'/article');
 await driver.wait(async()=>driver.executeScript(`return !!document.querySelector('#xgoose-root')?.shadowRoot?.querySelector('.toggle')`),20000,'content script did not mount');
 const shadow=await driver.findElement(By.id('xgoose-root')).getShadowRoot();

 // Hide every launcher through Settings, then open through the toolbar route.
 const articleHandle = await driver.getWindowHandle();
 await driver.switchTo().window(extensionHandle);
 await driver.get(origin+'/options.html');
 await driver.wait(until.elementLocated(By.css('#section-personalization:not([inert]) #launcherVisibility')),10000);
 await driver.executeScript("document.querySelector('#launcherVisibility').scrollIntoView({block:'center'});");
 await driver.findElement(By.css('#launcherVisibility option[value="never"]')).click();
 await driver.findElement(By.id('saveBtn')).click();
 await driver.wait(async()=>driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.storage.local.get('xgoose.settings').then(d=>done(d['xgoose.settings'].launcherVisibility==='never'));`),10000);
 await driver.navigate().refresh();
 await driver.wait(async()=>driver.executeScript("return document.querySelector('#launcherVisibility')?.value==='never'"),10000,'never did not reload');
 await driver.switchTo().window(articleHandle);
 await driver.wait(async()=>driver.executeScript("return getComputedStyle(document.querySelector('#xgoose-root').shadowRoot.querySelector('.toggle')).display==='none'"),10000,'never did not hide existing launcher');
 // Deliver the content message sent by the toolbar action.
 await driver.switchTo().window(extensionHandle);
 const toolbarResult = await driver.executeAsyncScript(`const url=arguments[0],done=arguments[arguments.length-1];(async()=>{const tabs=await browser.tabs.query({});const tab=tabs.find(t=>t.url===url);if(!tab)throw Error('Article tab missing: '+JSON.stringify(tabs.map(t=>({id:t.id,url:t.url}))));await browser.tabs.sendMessage(tab.id,{kind:'cs:toggle_panel'});return true;})().then(done,e=>done({error:String(e)}));`,base+'/article');
 assert.equal(toolbarResult,true,JSON.stringify(toolbarResult));
 await driver.switchTo().window(articleHandle);
 await driver.wait(async()=>driver.executeScript("return !!document.querySelector('#xgoose-root').shadowRoot.querySelector('.panel.open')"),10000);
 await (await shadow.findElement(By.css('.btn-close'))).click();
 assert.equal(await driver.executeScript("return getComputedStyle(document.querySelector('#xgoose-root').shadowRoot.querySelector('.toggle')).display"),'none');
 await driver.switchTo().window(extensionHandle);
 await driver.executeScript("document.querySelector('#launcherVisibility').scrollIntoView({block:'center'});");
 await driver.findElement(By.css('#launcherVisibility option[value="always"]')).click();
 await driver.findElement(By.id('saveBtn')).click();
 await driver.switchTo().window(articleHandle);
 await driver.wait(async()=>(await shadow.findElement(By.css('.toggle'))).isDisplayed(),10000);
 // Keep the launcher rendered while normal site layers and browser fullscreen cover it.
 const launcherCovered = () => driver.executeScript(`const root=document.querySelector('#xgoose-root'),r=root.shadowRoot.querySelector('.toggle').getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)!==root;`);
 for(const selector of ['html','video']) {
  await driver.executeScript(`const player=document.createElement('div');player.id='site-player';player.style.cssText='position:fixed;inset:0;z-index:2000;background:black';const video=document.createElement('video');video.controls=true;player.append(video);const b=document.createElement('button');b.id='enter-fullscreen';b.textContent='Fullscreen';b.onclick=()=>document.querySelector(arguments[0]).requestFullscreen();player.append(b);document.body.append(player);`,selector);
  assert.equal(await (await shadow.findElement(By.css('.toggle'))).isDisplayed(),true);
  assert.equal(await launcherCovered(),false,'ordinary navigation cannot cover the launcher');
  await driver.findElement(By.id('enter-fullscreen')).click();
  await driver.wait(async()=>driver.executeScript("return !!document.fullscreenElement && document.querySelector('#xgoose-root').hasAttribute('data-fullscreen')"),10000,selector+' did not enter native fullscreen');
  assert.equal(await (await shadow.findElement(By.css('.toggle'))).isDisplayed(),false,selector+' hides launcher without closing chat');
  assert.equal(await launcherCovered(),true,selector+' fullscreen covers launcher');
  await driver.executeAsyncScript(`const done=arguments[arguments.length-1];document.exitFullscreen().then(()=>done(true));`);
  await driver.wait(async()=>driver.executeScript("return !document.fullscreenElement && !document.querySelector('#xgoose-root').hasAttribute('data-fullscreen')"),10000);
  await driver.executeScript("document.querySelector('#site-player').remove();");
  assert.equal(await launcherCovered(),false,'launcher remains reachable after fullscreen');
 }
 console.log('launcher: Settings never persists, toolbar message opens hidden chat, ordinary navigation stays below controls; native fullscreen hides overlay');
 // A site can stretch every top-level div over the viewport, including our host.
 await driver.executeScript(`
  const style=document.createElement('style');
  style.id='stretch-roots';
  style.textContent='body > div {position:fixed;inset:0;pointer-events:auto}';
  document.head.append(style);
  document.querySelector('h1').addEventListener('contextmenu', event => {
   event.preventDefault();
   event.currentTarget.dataset.contextMenu=String(event.isTrusted);
  }, {once:true});
 `);
 const heading=await driver.findElement(By.css('h1'));
 await driver.actions().contextClick(heading).perform();
 assert.equal(await heading.getAttribute('data-context-menu'),'true','the page should receive right-clicks outside xgoose');
 await (await shadow.findElement(By.css('.toggle'))).click();
 await driver.wait(async()=>driver.executeScript("return !!document.querySelector('#xgoose-root').shadowRoot.querySelector('.panel.open')"),10000,'panel did not open');
 await driver.executeScript("document.querySelector('#stretch-roots').remove()");
 console.log('pointer events: a full-size host lets the page receive right-clicks and the launcher opens chat');
 await driver.executeScript("window.dispatchEvent(new Event('xgoose:user-scripts-required'))");
 await (await shadow.findElement(By.css('.in-text'))).sendKeys('Read this page and summarize how xgoose works.');
 await (await shadow.findElement(By.css('.btn-send'))).click();
 const liveMarkdown = () => driver.executeScript(`
  const root=document.querySelector('#xgoose-root').shadowRoot;
  const message=root.querySelector('.msg-ai');
  return {heading:message?.querySelector('h2')?.textContent, strong:message?.querySelector('li strong')?.textContent,
   text:message?.textContent, href:message?.querySelector('a')?.href, cell:message?.querySelector('td:last-child')?.textContent,
   code:message?.querySelector('pre code')?.textContent, streaming:getComputedStyle(root.querySelector('.btn-stop')).display!=='none'};
 `);
 await driver.wait(async()=>(await liveMarkdown()).heading==='Live research', 20000, 'Markdown heading did not render while streaming');
 const firstMarkdown = await liveMarkdown();
 assert.equal(firstMarkdown.strong,'Fixture');
 assert.match(firstMarkdown.text,/See \[the source/);
 assert.equal(firstMarkdown.streaming,true);
 assert.equal((await shadow.findElements(By.css('.btn-share-image'))).length,0);
 const inlineGuide='[data-user-scripts-guide="inline"]';
 await driver.wait(async()=>(await shadow.findElements(By.css(inlineGuide))).length===1,10000,'inline guide did not appear while streaming');
 continueMarkdown();
 await driver.wait(async()=>(await liveMarkdown()).code==='const value = 2;', 20000, 'Markdown code did not render before stream completion');
 const nextMarkdown = await liveMarkdown();
 assert.equal(nextMarkdown.href,base+'/article');
 assert.equal(nextMarkdown.cell,'2');
 assert.equal(nextMarkdown.streaming,true);
 finishMarkdown();
 await driver.wait(async()=>{
  const state=await driver.executeScript(`const r=document.querySelector('#xgoose-root')?.shadowRoot;return {done:r?.textContent.includes('Firefox research complete.'),error:r?.querySelector('.msg-err')?.textContent};`);
  if(state.error)throw new Error('Firefox conversation failed: '+state.error);
  return state.done;
 },60000,'AI streaming did not complete');
 console.log('page reading and live Markdown passed');
 assert.equal(requests.length,2);
 const offered = requests[0].tools.map(tool => tool.function.name);
 assert.ok(offered.includes('skill_call') && offered.includes('read_page'));
 assert.ok(!offered.includes('js_exec'),'disabled optional permission must hide js_exec');
 assert.doesNotMatch(JSON.stringify(requests[0].messages), /Use raw `js_exec`/);
 assert.ok(requests[1].messages.some(m=>m.role==='tool'&&JSON.stringify(m).includes('Research the web')),'read_page did not return page content');
 await writeFile('artifacts/firefox-e2e/research.png',await driver.takeScreenshot(),'base64');

 const share=await shadow.findElement(By.css('.btn-share-image'));
 assert.equal((await shadow.findElements(By.css(inlineGuide))).length,1,'the share footer must not duplicate the inline User Scripts guide');
 assert.equal((await shadow.findElements(By.css(`.msg-ai-actions + ${inlineGuide}`))).length,1,'the inline guide belongs below the share footer');
 assert.equal(await share.getText(),'Share image');
 await share.click();
 const previewSize=()=>driver.executeScript(`const image=document.querySelector('#xgoose-root').shadowRoot.querySelector('.share-preview-image');return [image?.naturalWidth || 0,image?.naturalHeight || 0];`);
 await driver.wait(async()=>(await previewSize())[0]>=720,10000,'Firefox share preview did not load');
 const dimensions=await previewSize();
 const downloadShare=async()=>{
  await rm(sharePng,{force:true});
  await (await shadow.findElement(By.css('.share-sheet-submit'))).click();
  await driver.wait(async()=>{
   const bytes=await readFile(sharePng).catch(()=>null);
   return bytes?.subarray(-8,-4).toString()==='IEND';
  },10000,'Firefox did not download a complete PNG');
  return readFile(sharePng);
 };
 const downloaded=await downloadShare();
 assert.equal(downloaded.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
 assert.deepEqual([downloaded.readUInt32BE(16),downloaded.readUInt32BE(20)],dimensions);
 await share.click();
 await driver.wait(async()=>(await previewSize())[0]>=720,10000);
 await (await shadow.findElement(By.css('.share-sheet-copy'))).click();
 await driver.wait(async()=>(await shadow.findElement(By.css('.status'))).getText().then(text=>text==='Copied image'),10000,'Firefox did not copy the image');
 const copied=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];navigator.clipboard.read().then(items=>items[0].getType('image/png')).then(blob=>createImageBitmap(blob)).then(bitmap=>done([bitmap.width,bitmap.height]),error=>done(String(error)));`);
 assert.deepEqual(copied,dimensions);
 const setShareLanguage=async language=>{
  await driver.switchTo().window(extensionHandle);
  await driver.executeAsyncScript(`const [language,done]=arguments,key='xgoose.settings';browser.storage.local.get(key).then(data=>browser.storage.local.set({[key]:{...data[key],language}})).then(()=>done(true));`,language);
  await driver.switchTo().window(articleHandle);
 };
 await setShareLanguage('zh-CN');
 await driver.wait(async()=>await share.getText()==='分享图片',10000);
 await share.click();
 await driver.wait(async()=>await (await shadow.findElement(By.css('.share-sheet-submit'))).getText()==='保存图片',10000);
 await writeFile('artifacts/firefox-e2e/share-image-zh.png',await driver.takeScreenshot(),'base64');
 await (await shadow.findElement(By.css('.share-sheet-close'))).click();
 await setShareLanguage('en');
 await driver.wait(async()=>await share.getText()==='Share image',10000);

 await driver.switchTo().window(extensionHandle);
 const session=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.runtime.sendMessage({kind:'sw:session',payload:{op:'list'}}).then(rows=>done(rows.find(row=>row.title.startsWith('Read this page'))),error=>done(String(error)));`);
 const provenance=session.messages.at(-1).xgooseShareOrigin;
 assert.equal(provenance.site,'127.0.0.1');
 assert.ok(Number.isFinite(provenance.at));
 const historyId='share-image-history-fixture';
 await driver.executeAsyncScript(`const [value,done]=arguments;browser.runtime.sendMessage({kind:'sw:session',payload:{op:'save',value}}).then(()=>done(true),error=>done(String(error)));`,{
  ...session,id:historyId,title:'Share image history fixture',origin:'https://another-site.example',updatedAt:Date.UTC(2030,1,1),
  messages:[...session.messages,
   {role:'user',content:'Interrupted question'},
   {role:'assistant',content:'Unfinished reply',xgooseShareOrigin:null},
   {role:'user',content:'Earlier saved question'},
   {role:'assistant',content:'Earlier saved answer'},
  ],
 });
 await driver.switchTo().window(articleHandle);
 await (await shadow.findElement(By.css('.btn-history'))).click();
 await driver.wait(async()=>(await shadow.findElements(By.css(`.history-item[data-id="${historyId}"]`))).length===1,10000);
 await (await shadow.findElement(By.css(`.history-item[data-id="${historyId}"]`))).click();
 await driver.wait(async()=>(await shadow.findElements(By.css('.msg-ai'))).length===3,10000);
 const historyShares=await shadow.findElements(By.css('.btn-share-image'));
 assert.equal(historyShares.length,2,'interrupted replies must not get share buttons');
 await historyShares[0].click();
 await driver.wait(async()=>(await previewSize())[0]>=720,10000);
 await (await shadow.findElement(By.css('.share-adjust summary'))).click();
 const turnChoices=await shadow.findElements(By.css('input[name="turn"]'));
 assert.equal(turnChoices.length,2,'the interrupted turn must be absent from turn selection');
 await turnChoices[0].click();
 await driver.wait(()=>driver.executeScript(`const image=document.querySelector('#xgoose-root').shadowRoot.querySelector('.share-preview-image');return image.hidden && !image.hasAttribute('src') && getComputedStyle(image).display==='none';`),10000,'an empty selection must hide the old PNG');
 await turnChoices[0].click();
 await driver.wait(async()=>(await previewSize())[0]>=720,10000);
 assert.ok((await downloadShare()).equals(downloaded),'replayed answer must retain its original share image even after saving from a different site');
 console.log('share image: Firefox preview, PNG save, clipboard, Chinese interface, answer provenance, draft filtering and empty selection passed');

 // Global type-to-focus handlers see a shadow textarea as its DIV host.
 // Keep real Firefox key events inside the panel while native editing works.
 await driver.executeScript(`
  const composer=document.createElement('textarea');composer.id='host-composer';document.body.appendChild(composer);
  window.hostKeyEvents=[];
  for(const type of ['keydown','keypress','keyup'])document.addEventListener(type,event=>{
   window.hostKeyEvents.push(type);
   if(type==='keydown'&&event.key.length===1&&!event.target.matches('textarea,input,[contenteditable="true"]'))composer.focus();
  });
 `);
 const composer=await shadow.findElement(By.css('.in-text'));
 await composer.sendKeys('Firefox keyboard focus');
 assert.equal(await composer.getAttribute('value'),'Firefox keyboard focus');
 assert.equal(await driver.findElement(By.id('host-composer')).getAttribute('value'),'');
 assert.equal(await driver.executeScript('return window.hostKeyEvents.length'),0);
 await composer.sendKeys(Key.SHIFT,Key.ENTER,Key.NULL);
 assert.equal(await composer.getAttribute('value'),'Firefox keyboard focus\n');
 await driver.executeScript(`document.querySelector('#xgoose-root').shadowRoot.querySelector('.in-text').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,composed:true}));`);
 assert.equal(requests.length,2,'IME Enter must not send');
 await driver.findElement(By.id('host-composer')).sendKeys('Host typing');
 assert.equal(await driver.findElement(By.id('host-composer')).getAttribute('value'),'Host typing');
 await composer.sendKeys('returns to panel');
 assert.equal(await composer.getAttribute('value'),'Firefox keyboard focus\nreturns to panel');
 assert.equal(await driver.findElement(By.id('host-composer')).getAttribute('value'),'Host typing');
 await composer.clear();
 await writeFile('artifacts/firefox-e2e/keyboard-focus.png',await driver.takeScreenshot(),'base64');
 console.log('Firefox keyboard isolation, focus, Shift+Enter, IME and host input passed');
 // Built-in page-world injection and structured invocation need no optional userScripts permission.
 await driver.switchTo().window(extensionHandle);
 await driver.executeScript("location.href=arguments[0]",origin+'/options.html');
 await driver.switchTo().newWindow('tab');
 await driver.get('https://news.ycombinator.com/');
 await driver.wait(async()=>driver.executeScript(`return typeof window.xgoose?.skills?.hn?.frontPage==='function'||!!window.xgoose?.skills?.hn`),30000,'built-in HN skill did not load');
 const snapshot=await driver.executeScript('return Object.keys(window.xgoose.skills.hn)');assert.ok(snapshot.length>5);
 // The options tab is already loaded. Reloading it here can destroy the
 // asynchronous RPC callback after the old provider field satisfies the wait.
 await driver.switchTo().window(extensionHandle);
 await driver.wait(until.elementLocated(By.id('provider')),10000);
 const builtin=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];(async()=>{const [t]=await browser.tabs.query({url:'https://news.ycombinator.com/*'});const r=await browser.scripting.executeScript({target:{tabId:t.id},func:()=>browser.runtime.sendMessage({kind:'sw:skill_invoke',payload:{namespace:'hn',functionName:'getRateLimit',args:{},timeoutMs:5000}})});done(r[0].result)})().catch(e=>done({error:String(e)}));`);
 assert.equal(builtin.ok,true,JSON.stringify(builtin));console.log('built-in structured skill call passed without optional permission');
 await driver.switchTo().window(extensionHandle);
 await driver.executeScript("location.href=arguments[0]",origin+'/onboarding.html');
 await driver.wait(until.elementLocated(By.id('openExtensions')),10000);
 await driver.wait(async()=>driver.executeScript(`return document.getElementById('permissionState')?.textContent.includes('Built-in skills are ready')`),10000,'onboarding script did not initialize');
 await driver.findElement(By.id('permissionStepSummary')).click();
 await driver.findElement(By.id('openExtensions')).click();
 // Approve the prompt in this isolated automation profile only.
 await driver.setContext(firefox.Context.CHROME);

 await driver.wait(async()=>driver.executeScript(`return !!document.getElementById('addon-webext-permissions-notification')?.querySelector('moz-checkbox')?.shadowRoot?.querySelector('input[type="checkbox"]')`),10000,'User Scripts prompt checkbox did not render').catch(async error=>{console.error('Permission prompt DOM',await driver.executeScript(`return {notification:document.getElementById('addon-webext-permissions-notification')?.outerHTML,panel:document.getElementById('notification-popup')?.outerHTML?.slice(-12000)}`));throw error;});
 const prompt=await driver.executeScript(`const n=document.getElementById('addon-webext-permissions-notification');const checkbox=n.querySelector('moz-checkbox');return {text:n.textContent,hasScriptCheckbox:!!checkbox};`);assert.equal(prompt.hasScriptCheckbox,true);
 await driver.executeScript(`const c=document.getElementById('addon-webext-permissions-notification').querySelector('moz-checkbox');c.shadowRoot.querySelector('input[type="checkbox"]').click();`);
 await driver.wait(async()=>driver.executeScript(`return !document.getElementById('addon-webext-permissions-notification')?.button?.disabled`),10000,'permission button remained disabled');
 await driver.executeScript(`const n=document.getElementById('addon-webext-permissions-notification');n.button.click();`);
 await driver.setContext(firefox.Context.CONTENT);
 await driver.wait(async()=>driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.permissions.contains({permissions:['userScripts']}).then(done);`),10000,'optional permission not granted');
 await driver.switchTo().window(extensionHandle);
 await driver.executeScript("location.href=arguments[0]",origin+'/options.html');
 await driver.wait(until.elementLocated(By.id('provider')),10000);
 const custom=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];(async()=>{
  const t=await browser.tabs.create({url:arguments[0]});
  await new Promise(r=>setTimeout(r,1500));
  const results=await browser.scripting.executeScript({target:{tabId:t.id},func:()=>browser.runtime.sendMessage({kind:'sw:page_exec',payload:{code:'return {answer:6*7,title:document.title};',execId:'firefox-test',timeoutMs:5000}})});
  done(results[0].result);
 })().catch(e=>done({error:String(e)}));`,base+'/article');
 assert.equal(custom.ok,true,JSON.stringify(custom));assert.equal(custom.result.answer,42);console.log('custom script execution passed');
 // Use the actual Firefox content realm and background transport for context regression.
 const contextResults=[];
 const longPrompt='evidence '.repeat(150000)+'FINAL_GOAL';
 for(const scenario of [{name:'large',model:'luna',prompt:longPrompt,window:'1,050,000',compact:false},{name:'small',model:'gpt-4o-mini',prompt:longPrompt,window:'128,000',compact:true},{name:'recovery',model:'luna',prompt:'evidence '.repeat(40000)+' Force a context rejection and preserve FINAL_GOAL.',window:'1,050,000',compact:true,reject:true}]){
  contextFixture={...scenario,normal:0,summaries:0};
  await driver.switchTo().window(extensionHandle);
  await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.storage.local.get('xgoose.settings').then(d=>browser.storage.local.set({'xgoose.settings':{...d['xgoose.settings'],model:arguments[0]}})).then(()=>done(true));`,scenario.model);
  await driver.switchTo().newWindow('tab');await driver.get(base+'/article?context='+scenario.name);
  await driver.wait(()=>driver.executeScript(`return !!document.querySelector('#xgoose-root')?.shadowRoot?.querySelector('.btn-send:enabled')`),20000,'context chat did not finish loading');
  const root=await driver.findElement(By.id('xgoose-root')).getShadowRoot();
  if(!await driver.executeScript(`return !!document.querySelector('#xgoose-root').shadowRoot.querySelector('.panel.open')`))await (await root.findElement(By.css('.toggle'))).click();
  await driver.wait(async()=>(await root.findElement(By.css('.btn-new'))).isDisplayed(),10000,'context chat did not open');
  await (await root.findElement(By.css('.btn-new'))).click();
  await driver.executeScript(`const el=document.querySelector('#xgoose-root').shadowRoot.querySelector('.in-text');el.value=arguments[0];el.dispatchEvent(new Event('input',{bubbles:true}));`,scenario.prompt);
  await (await root.findElement(By.css('.btn-send'))).click();
  await driver.wait(async()=>{
   const state=await driver.executeScript(`const r=document.querySelector('#xgoose-root')?.shadowRoot;return {done:r?.textContent.includes(arguments[0]),error:r?.querySelector('.msg-err')?.textContent};`,`Context fixture ${scenario.name} completed.`);
   if(state.error)throw new Error('Context fixture failed: '+state.error);return state.done;
  },120000,'Context scenario did not complete: '+scenario.name);
  await driver.wait(async()=>!(await (await root.findElement(By.css('.btn-stop'))).isDisplayed()),20000);
  const title=await (await root.findElement(By.css('.context-meter'))).getAttribute('title');
  assert.ok(title.includes(scenario.window+' tokens'),title);assert.ok(!title.includes('UTF-8 bytes'),title);
  assert.equal(contextFixture.normal,scenario.reject?2:1);
  assert.equal(contextFixture.summaries>0,scenario.compact);
  if(scenario.name==='large')assert.ok(contextFixture.sent.tools.some(tool=>tool.function.name==='js_exec'),'granted optional permission must restore js_exec');
  if(!scenario.compact)assert.ok(JSON.stringify(contextFixture.sent).includes(longPrompt),'large context was truncated');
  contextResults.push({name:scenario.name,model:scenario.model,normalRequests:contextFixture.normal,summaryRequests:contextFixture.summaries});
  await writeFile(`artifacts/firefox-e2e/context-${scenario.name}.png`,await driver.takeScreenshot(),'base64');
  await driver.close();await driver.switchTo().window(extensionHandle);
 }
 contextFixture=null;console.log('Firefox context windows and automatic recovery passed',JSON.stringify(contextResults));
 const recoveryResults=await reviewRecovery(driver,{extensionHandle,base});
 // Exercise the Exa account bridge in the real Firefox event page, with no paid provider call.
 const search=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];(async()=>{
  const bg=await browser.runtime.getBackgroundPage(),original=bg.fetch.bind(bg),calls=[];
  await browser.storage.local.set({'xgoose.account':{user:{id:'search-owner',email:'fixture@example.test',name:null,avatar_url:null,email_verified:true,is_admin:false},accessToken:'fixture-token',refreshToken:'fixture-refresh',accessTokenExpiresAt:'2100-01-01T00:00:00Z',lastSeenAt:0}});
  bg.fetch=async(input,init)=>{if(String(input)==='https://api.xgoose.org/ai/v1/search'){calls.push({body:JSON.parse(init.body),id:new bg.Headers(init.headers).get('Idempotency-Key'),authorized:new bg.Headers(init.headers).get('authorization')==='Bearer fixture-token'});return new bg.Response(JSON.stringify({provider:'exa',results:[{url:'https://example.org/source',highlights:['PUBLIC_EVIDENCE']}],charged_micros:7000}),{headers:{'content-type':'application/json'}});}return original(input,init);};
  try{const id=crypto.randomUUID(),result=await browser.runtime.sendMessage({kind:'sw:search_web',payload:{query:'public missing fact',requestId:id,accountId:'search-owner'}});done({result,calls,id});}
  finally{bg.fetch=original;await browser.storage.local.remove('xgoose.account');}
 })().catch(e=>done({error:String(e)}));`);
 assert.equal(search.result?.provider,'exa',JSON.stringify(search));assert.equal(search.result.charged_micros,7000);assert.deepEqual(search.calls,[{body:{query:'public missing fact'},id:search.id,authorized:true}]);
 console.log('Firefox Exa search: authenticated event-page transport, query-only body and cost receipt passed');
 // Real Firefox notifications remain opt-in and receipts enter Hosted transcript uploads.
 const notificationState=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.runtime.sendMessage({kind:'sw:notification_status'}).then(done,e=>done({error:String(e)}));`);
 assert.equal(notificationState.enabled,false);assert.equal(notificationState.supported,true);
 await driver.get(origin+'/options.html');
 await driver.wait(until.elementLocated(By.css('#section-personalization:not([inert]) #notificationsEnabled')),10000);
 assert.equal(await driver.findElement(By.id('notificationsEnabled')).isSelected(),false);
 console.log('Firefox notifications: default off and optional browser permission declared');
 // Synthetic transport fixture in the real Firefox event page. No Google calls.
 await driver.switchTo().window(extensionHandle);
 await driver.executeAsyncScript(`const done=arguments[arguments.length-1];(async()=>{
  const bg=await browser.runtime.getBackgroundPage();
  bg.analyticsFixture={requests:[],technical:true,location:false};
  const original=bg.fetch.bind(bg),contains=bg.browser.permissions.contains.bind(bg.browser.permissions);
  bg.browser.permissions.contains=opts=>opts.data_collection?Promise.resolve(opts.data_collection.every(type=>type==='technicalAndInteraction'?bg.analyticsFixture.technical:type==='locationInfo'?bg.analyticsFixture.location:false)):contains(opts);
  bg.fetch=async(input,init)=>{const url=String(typeof input==='string'?input:input.url);if(url.startsWith('https://api.xgoose.org')){if(url.endsWith('/a/collect'))bg.analyticsFixture.requests.push(JSON.parse(init.body));return new bg.Response(null,{status:204});}return original(input,init);};
  const data=await browser.storage.local.get('xgoose.settings');await browser.storage.local.set({'xgoose.settings':{...data['xgoose.settings'],analyticsEnabled:true}});
  await browser.runtime.sendMessage({kind:'sw:track',payload:{event:'firefox_analytics_fixture',device:{language:'en',screen_resolution:'1440x900'},params:{engagement_time_msec:15000}}});
  done(true);
 })().catch(e=>done({error:String(e)}));`);
 await driver.wait(()=>driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.runtime.getBackgroundPage().then(bg=>done(bg.analyticsFixture.requests.some(r=>r.events.some(e=>e.name==='firefox_analytics_fixture'))));`),20000);
 const telemetry=await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.runtime.getBackgroundPage().then(bg=>done(bg.analyticsFixture.requests.find(r=>r.events.some(e=>e.name==='firefox_analytics_fixture'))));`);
 assert.equal(telemetry.identity_version,2);assert.equal(telemetry.location_consent,false);assert.equal(telemetry.device.screen_resolution,'1440x900');assert.equal(telemetry.events.find(e=>e.name==='firefox_analytics_fixture').params.engagement_time_msec,15000);
 await driver.executeAsyncScript(`const done=arguments[arguments.length-1];browser.runtime.getBackgroundPage().then(async bg=>{bg.analyticsFixture.technical=false;await browser.runtime.sendMessage({kind:'sw:track',payload:{event:'firefox_no_consent_fixture'}});setTimeout(()=>done(bg.analyticsFixture.requests.every(r=>r.events.every(e=>e.name!=='firefox_no_consent_fixture'))),1800);});`).then(value=>assert.equal(value,true));
 console.log('Firefox analytics: real event-page forwarding, device metadata, engagement and consent gates passed');
 const report={passed:true,browserVersion:version,builtInSkills:skills.length,providerRequests:requests.length,contextResults,launcherNever:true,toolbarOpensHidden:true,normalOverlayStacking:true,nativeFullscreen:true,keyboardIsolation:true,largeModelInputAbove128K:true,smallModelCompaction:true,contextRejectionRetry:true,readPage:true,streaming:true,shareImage:{width:dimensions[0],height:dimensions[1],saved:true,copied:true,replay:true,draftFiltering:true,emptySelection:true},builtinWithoutOptionalPermission:true,userScriptsPermission:true,customExecution:true,exaSearchTransport:true,analyticsConsent:true,analyticsDevice:true};
 report.recoveryResults=recoveryResults;
 report.networkCompatibility=await networkCompatibility(driver,{base,extensionHandle});
 await writeFile('artifacts/firefox-e2e/report.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}catch(error){if(driver){try{await driver.setContext(firefox.Context.CONTENT);await writeFile('artifacts/firefox-e2e/failure.png',await driver.takeScreenshot(),'base64');console.error(await driver.executeScript("return (document.querySelector('#xgoose-root')?.shadowRoot?.querySelector('.msgs')?.textContent||document.body.innerText).slice(-1500)"));console.error('provider requests',requests.length);}catch{}}throw error;}
finally{if(driver)await driver.quit();server.close();}
