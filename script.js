"use strict";
/* ============================================================
   FLOODED ROTARY VANE COMPRESSOR SIMULATOR
   Physics · Animation · Component Inspector · Fault Engine
   ============================================================ */
const $ = id => document.getElementById(id);

// ---------------- State ----------------
const S = {
  running:false, fault:false,
  rpm:0, vfdHz:60, setpoint:100, demand:60,
  sumpPsi:0, dischPsi:0, plantPsi:0, oilTemp:75, oilLevel:70,
  inletPos:1, mpvOpen:false, tbvPos:0, carryover:false,
  vacOpen:false, releaseOpen:false,
  reliefOpen:false, reliefBlowdown:false, airendPsi:0,
  pilotPsi:0, time:0,
  // fault engine
  faultMode:"none", leak:false,
  psvOpen:false, bladeInstability:false,
  _vacFaultLogged:false, _reliefFailLogged:false, _mpvFaultLogged:false
};

const AMBIENT=75, RATED_RPM=1800, RATED_CFM=400;
const ALARM_T=225, TRIP_T=235, TBV_T=190, MPV_PSI=60, RELIEF_CRACK=150, PSV_CRACK=165;

const FAULT_INFO={
  none:{label:"NONE", desc:"No fault active. Machine operates normally."},
  oilLeak:{label:"OIL LEAK",
    desc:"External oil leak. Level drops while running → low-oil alarm, reduced sealing/cooling, possible 235°F trip."},
  reliefFailClosed:{label:"OIL RELIEF FAILS CLOSED",
    desc:"Relief valve will not unseat on shutdown. Trapped oil/air remains in the vane discharge pocket. Restart is blocked until repaired and pressure bleeds off."},
  servoStuckOpen:{label:"SERVO STUCK OPEN / PASSING",
    desc:"Contaminated servo passes full pressure incorrectly — inlet cannot modulate/unload. Sump pressure climbs until the sump PSV lifts and an overpressure fault trips the machine."},
  servoStuckClosed:{label:"SERVO STUCK CLOSED / BLOCKED",
    desc:"Blocked servo pilot. The unloader cannot open for loaded operation. Motor runs but the compressor produces little or no air."},
  vacuumFail:{label:"VACUUM VALVE FAILURE",
    desc:"On unload/stop/modulation the vacuum valve fails to admit atmosphere or recirculate. The vane chamber cannot stabilize → violent rotor/vane instability until corrected."},
  mpvStuckOpen:{label:"MPV STUCK OPEN / BACKFLOW",
    desc:"Minimum pressure valve sticks open. Plant header air leaks backward into the sump during shutdown or low demand, holding pressure up abnormally."}
};

// ---------------- Event log ----------------
function log(msg, cls="i"){
  const el=$("log"), t=S.time.toFixed(0).padStart(4,"0");
  el.insertAdjacentHTML("afterbegin",
    `<div><span class="t">[t+${t}s]</span> <span class="${cls}">${msg}</span></div>`);
  while(el.children.length>70) el.lastChild.remove();
}

// ---------------- Fault engine ----------------
function setFault(mode){
  S.faultMode = mode || "none";
  S.leak = S.faultMode==="oilLeak";
  S._vacFaultLogged=false; S._reliefFailLogged=false; S._mpvFaultLogged=false;

  const info=FAULT_INFO[S.faultMode] || FAULT_INFO.none;
  $("faultSelect").value=S.faultMode;
  $("faultActiveText").textContent=info.label;
  $("faultDesc").textContent=info.desc;

  if(S.faultMode==="none") log("Fault cleared / maintenance repair completed.","g");
  else log("FAULT INJECTED — "+info.label,"w");
}

// ---------------- Controls ----------------
$("faultSelect").onchange=e=>{
  const info=FAULT_INFO[e.target.value]||FAULT_INFO.none;
  $("faultDesc").textContent=info.desc;
};
$("btnApplyFault").onclick=()=>setFault($("faultSelect").value);
$("btnClearFault").onclick=()=>setFault("none");

$("btnStart").onclick=()=>{
  if(S.fault){ log("START BLOCKED — fault latched. Reset first.","f"); return; }
  if(S.oilLevel<8){ log("START BLOCKED — oil level below 8% (dry-start protection).","f"); return; }
  if(S.faultMode==="reliefFailClosed" && S.airendPsi>3){
    log("START BLOCKED — oil relief failed closed; trapped airend pressure remains. Repair / bleed down required.","f"); return;
  }
  if(S.faultMode==="servoStuckClosed")
    log("START WARNING — servo stuck closed. Motor will run but inlet cannot open: no air production expected.","w");
  if(S.faultMode==="servoStuckOpen")
    log("START WARNING — servo stuck open/passing. Overpressure / PSV scenario armed.","w");

  S.running=true;
  log("COMPRESSOR START — VFD ramping to "+S.vfdHz+" Hz.","g");
};

$("btnStop").onclick=()=>{ if(S.running){ S.running=false; log("Manual STOP commanded.","i"); } };

$("btnReset").onclick=()=>{
  if(S.oilTemp>=TRIP_T){ log("RESET BLOCKED — oil temp still ≥235°F. Let it cool.","f"); return; }
  if(S.faultMode==="reliefFailClosed" && S.airendPsi>3){
    log("RESET BLOCKED — relief valve still failed closed with trapped airend pressure.","f"); return;
  }
  S.fault=false; log("Fault reset.","g");
};

$("vfd").oninput=e=>{
  S.vfdHz=+e.target.value;
  $("vfdVal").textContent=S.vfdHz;
  $("vfdPct").textContent=Math.round(S.vfdHz/60*100);
};
$("setpoint").oninput=e=>{ S.setpoint=+e.target.value; $("spVal").textContent=S.setpoint; drawSpring(); };
$("demand").oninput=e=>{ S.demand=+e.target.value; $("demVal").textContent=S.demand; };
$("btnAddOil").onclick=()=>{ S.oilLevel=Math.min(100,S.oilLevel+10); log("Oil added — level "+S.oilLevel.toFixed(0)+"%.","g"); };
$("btnDrainOil").onclick=()=>{ S.oilLevel=Math.max(0,S.oilLevel-10); log("Oil drained — level "+S.oilLevel.toFixed(0)+"%.","w"); };

$("btnLabels").onclick=e=>{
  const L=$("labelLayer"), on=L.style.display==="none";
  L.style.display=on?"":"none";
  e.target.classList.toggle("on",on);
  e.target.textContent=on?"HIDE LABELS":"SHOW ALL LABELS";
};

// ---------------- Airend geometry : eccentric rotor in stator bore ----------------
// Bore (stator inner wall) — vanes are solved out to THIS radius.
const SC={x:330,y:210}, STATOR_R=96;
// Minimum-clearance line points at the DISCHARGE port (~2 o'clock).
// Rotor centre is therefore offset the opposite way (down-left) by ECC.
const DISCHARGE_DEG=-50;      // screen angle of discharge port / tight clearance
const ECC=30;                 // eccentricity (bore 96 - rotor 52 = 44 max crescent)
const RC={
  x: SC.x + ECC*Math.cos(DISCHARGE_DEG*Math.PI/180),
  y: SC.y + ECC*Math.sin(DISCHARGE_DEG*Math.PI/180)
};
const ROTOR_R=52, VANE_INNER=34;
// Rotation direction chosen so cell volume DECREASES as vanes sweep toward discharge.
const ROT_DIR=-1;             // -1 = counter-clockwise on screen
(function buildVanes(){
  let html="";
  for(let i=0;i<8;i++)
    html+=`<line class="vane" data-i="${i}" x1="0" y1="0" x2="0" y2="0" stroke="#c9d6ea" stroke-width="5" stroke-linecap="round"/>`;
  $("vanes").innerHTML=html;
})();
let rotorAngle=0;
function updateVanes(){
  $("rotor").setAttribute("transform",`translate(${RC.x} ${RC.y}) rotate(${rotorAngle})`);
  const rad=rotorAngle*Math.PI/180;
  document.querySelectorAll(".vane").forEach(v=>{
    const i=+v.dataset.i, a=i*45*Math.PI/180;
    const wx=Math.cos(a+rad), wy=Math.sin(a+rad);
    const dx=RC.x-SC.x, dy=RC.y-SC.y;
    const b=2*(dx*wx+dy*wy), c=dx*dx+dy*dy-STATOR_R*STATOR_R;
    const L=(-b+Math.sqrt(Math.max(0,b*b-4*c)))/2;   // exact tip-to-bore length
    v.setAttribute("x1",(Math.cos(a)*VANE_INNER).toFixed(1));
    v.setAttribute("y1",(Math.sin(a)*VANE_INNER).toFixed(1));
    v.setAttribute("x2",(Math.cos(a)*L).toFixed(1));
    v.setAttribute("y2",(Math.sin(a)*L).toFixed(1));
    v.setAttribute("stroke", S.bladeInstability ? (Math.random()<.5?"#ff5252":"#ffd0d0") : "#c9d6ea");
  });
}

// ---------------- Servo spring drawing ----------------
function drawSpring(){
  const tension=(S.setpoint-60)/90;
  const x0=68, x1=138-tension*22, coils=7, w=(x1-x0)/coils;
  let d=`M${x0} 560`;
  for(let i=0;i<coils;i++) d+=` l${w/2} ${i%2?9:-9} l${w/2} ${i%2?-9:9}`;
  $("springCoil").setAttribute("d",d);
  $("servoSpool").setAttribute("x", x1+2);
  setText("servoText","SP "+S.setpoint+" PSI");
}

// ---------------- Particle system ----------------
const paths={
  airIn:$("airInPath"), airIn2:$("airIn2"), disch:$("dischPath"), mpvOut:$("mpvOutPath"),
  psvVent:$("psvVentPath"),
  oilMain:$("oilMain"), bypass:$("bypassPath"), cooler:$("coolerPath"),
  filter:$("filterPath"), toInj:$("toInj"), inj:$("injPath"), servoFeed:$("servoFeed"),
  pilot:$("pilotLine"), vac:$("vacPath"), oilReturn:$("oilReturnPath"),
  oilRelease:$("oilReleasePath"), reliefByp:$("reliefBypass")
};
const plen={}; for(const k in paths) plen[k]=paths[k].getTotalLength();
const PG=$("particles"), parts=[];
function spawn(k,color,r,speed,mix){
  const c=document.createElementNS("http://www.w3.org/2000/svg","circle");
  c.setAttribute("r",r); c.setAttribute("fill",color); PG.appendChild(c);
  parts.push({k,t:Math.random(),sp:speed,el:c,mix:!!mix});
}
(function seed(){
  const add=(n,k,c,r,s,m)=>{for(let i=0;i<n;i++)spawn(k,c,r,s,m);};
  add(4,"airIn","#4fc3f7",3,.9);      add(4,"airIn2","#4fc3f7",3,.9);
  add(6,"disch","#e8a33d",3.5,.8,true); add(5,"mpvOut","#4fc3f7",3,1);
  add(6,"psvVent","#ff5252",3.2,1.1,true);
  add(6,"oilMain","#d99a45",3.5,.55); add(5,"bypass","#d99a45",3,.6);
  add(6,"cooler","#d99a45",3,.45);    add(4,"filter","#d99a45",3,.6);
  add(6,"toInj","#d99a45",3,.5);      add(4,"inj","#d99a45",3,.6);
  add(3,"servoFeed","#d99a45",2,.5);
  add(8,"pilot","#e8a33d",2.6,.7,true);
  add(4,"vac","#4fc3f7",2.5,.8);
  add(3,"oilReturn","#d99a45",2.2,.5);
  add(4,"oilRelease","#d99a45",2.5,.5);
  add(7,"reliefByp","#e8a33d",2.8,.8,true);
})();
function pathActive(k){
  const flow=S.rpm/RATED_RPM*S.inletPos;
  switch(k){
    case "airIn": case "airIn2": return S.running&&flow>0.03;
    case "disch": return S.running&&flow>0.03;
    case "mpvOut": return (S.mpvOpen&&S.dischPsi>2)||(S.faultMode==="mpvStuckOpen"&&S.plantPsi>5);
    case "psvVent": return S.psvOpen;
    case "oilMain": case "filter": case "toInj": case "inj": case "servoFeed":
      return S.running&&S.rpm>100;
    case "bypass": return S.running&&S.rpm>100&&S.tbvPos<0.95;
    case "cooler": return S.running&&S.rpm>100&&S.tbvPos>0.05;
    case "pilot": return S.pilotPsi>8;
    case "vac": return S.vacOpen;
    case "oilReturn": return S.running&&S.rpm>100;
    case "oilRelease": return S.releaseOpen;
    case "reliefByp": return S.reliefOpen||S.reliefBlowdown;
    default: return false;
  }
}
function updateParticles(dt){
  const flow=Math.max(.15,S.rpm/RATED_RPM);
  for(const p of parts){
    const on=pathActive(p.k);
    p.el.setAttribute("opacity", on?0.95:0.05);
    if(!on) continue;
    let sp=flow;
    if(p.k==="bypass") sp*=(1-S.tbvPos);
    if(p.k==="cooler") sp*=S.tbvPos;
    if(p.k==="pilot") sp=Math.max(.25,S.pilotPsi/120);
    if(p.k==="oilRelease") sp=Math.max(.2,S.sumpPsi/120);
    if(p.k==="reliefByp") sp=Math.max(.3,S.airendPsi/100);
    if(p.k==="psvVent") sp=Math.max(.6,S.sumpPsi/150);
    if(p.k==="mpvOut" && S.faultMode==="mpvStuckOpen" && !S.running) sp=Math.max(.3,S.plantPsi/120);
    p.t+=dt*p.sp*sp; if(p.t>1)p.t-=1;
    const pt=paths[p.k].getPointAtLength(p.t*plen[p.k]);
    p.el.setAttribute("cx",pt.x); p.el.setAttribute("cy",pt.y);
    if(p.mix) p.el.setAttribute("fill",(Math.floor(p.t*14)%2)?"#e8a33d":"#4fc3f7");
  }
}

// ---------------- Physics ----------------
let lastAlarm={hiT:false,lowOil:false,carry:false};

function physics(dt){
  S.time+=dt;

  // --- VFD ramp ---
  const targetRpm=S.running&&!S.fault ? RATED_RPM*(S.vfdHz/60) : 0;
  S.rpm += (targetRpm-S.rpm)*Math.min(1,dt*0.8);
  if(!S.running&&S.rpm<5)S.rpm=0;

  // --- Servo pilot / unloader with faults ---
  let pilotTarget=Math.max(0,Math.min(S.sumpPsi,(S.sumpPsi-S.setpoint+10)*3));
  let targetInlet=S.running&&!S.fault ? Math.max(0.05,Math.min(1,1-S.pilotPsi/30)) : 0;

  if(S.faultMode==="servoStuckOpen"){
    // servo passes pressure so regulation is lost: inlet stays forced open, no unload
    pilotTarget=0;
    targetInlet=S.running&&!S.fault ? 1 : 0;
  }
  if(S.faultMode==="servoStuckClosed"){
    // blocked pilot: unloader cannot open for load
    pilotTarget=0;
    targetInlet=S.running&&!S.fault ? 0.02 : 0;
  }

  S.pilotPsi+=(pilotTarget-S.pilotPsi)*Math.min(1,dt*2);
  S.inletPos+=(targetInlet-S.inletPos)*Math.min(1,dt*1.5);

  // --- Vacuum valve / blade instability ---
  const needsVacuum = S.running && S.inletPos<0.25 && S.sumpPsi>40;
  const shutdownNeedsAir = !S.running && (S.airendPsi>10 || S.sumpPsi>20);
  const vacFaultActive = S.faultMode==="vacuumFail" && (needsVacuum || shutdownNeedsAir);
  S.bladeInstability=vacFaultActive;

  const vacNow=needsVacuum && !vacFaultActive;
  if(vacNow!==S.vacOpen){
    S.vacOpen=vacNow;
    log(vacNow?"VACUUM VALVE OPEN — recirculating air, inlet under vacuum (unload)."
              :"Vacuum valve closed — reloading.", vacNow?"i":"g");
  }
  if(vacFaultActive && !S._vacFaultLogged){
    S._vacFaultLogged=true;
    log("⚠ VACUUM VALVE FAILURE — atmospheric / recirculation path blocked. Rotor & vane instability detected.","w");
  }
  if(!vacFaultActive)S._vacFaultLogged=false;

  // --- Capacity ---
  const sealEff=S.oilLevel<30 ? 0.55+S.oilLevel/30*0.45 : 1;
  const vacBoost=S.vacOpen?0.04:0;
  let cfm=RATED_CFM*(S.rpm/RATED_RPM)*(S.inletPos+vacBoost)*sealEff;
  if(S.faultMode==="servoStuckClosed") cfm*=0.02;

  // --- Plant header pressure (for MPV backflow) ---
  if(S.mpvOpen && S.dischPsi>5) S.plantPsi += (S.dischPsi-S.plantPsi)*Math.min(1,dt*0.5);
  else S.plantPsi=Math.max(0,S.plantPsi-dt*(0.25+S.demand/100*1.2));

  // --- Sump pressure ---
  const inflow=cfm*0.055;
  const draw=S.mpvOpen ? S.demand*0.09*(0.4+S.sumpPsi/150) : 0;
  S.sumpPsi=Math.max(0,S.sumpPsi+(inflow-draw)*dt);

  // MPV stuck open → plant air leaks back into sump
  if(S.faultMode==="mpvStuckOpen" && S.plantPsi>S.sumpPsi+2){
    const back=(S.plantPsi-S.sumpPsi)*0.045;
    S.sumpPsi+=back*dt;
    S.plantPsi=Math.max(0,S.plantPsi-back*dt*0.4);
    if(!S._mpvFaultLogged){
      S._mpvFaultLogged=true;
      log("⚠ MPV STUCK OPEN — plant header air leaking back into sump.","w");
    }
  }

  if(!S.running)
    S.sumpPsi=Math.max(0,S.sumpPsi-dt*(S.releaseOpen?10:(S.mpvOpen?8:1.2)));

  // --- MPV ---
  const mpvNow=(S.sumpPsi>=MPV_PSI)||S.faultMode==="mpvStuckOpen";
  if(mpvNow!==S.mpvOpen){
    S.mpvOpen=mpvNow;
    if(S.faultMode==="mpvStuckOpen") log("⚠ MPV STUCK OPEN — check valve no longer holding 60 PSI minimum.","w");
    else log(mpvNow?"MPV OPEN — sump reached 60 PSI, delivering to plant."
                   :"MPV CLOSED — sump below 60 PSI, holding pressure for oil circulation.", mpvNow?"g":"w");
  }
  if(S.faultMode==="mpvStuckOpen") S.dischPsi=Math.max(0,(S.sumpPsi+S.plantPsi)/2-2);
  else S.dischPsi=S.mpvOpen?Math.max(0,S.sumpPsi-4):Math.max(0,S.dischPsi-dt*10);

  // --- Sump PSV / safety relief ---
  const psvNow=S.sumpPsi>=PSV_CRACK;
  if(psvNow!==S.psvOpen){
    S.psvOpen=psvNow;
    log(psvNow?"✖ SUMP PSV LIFTED — safety valve venting excessive separator pressure."
              :"Sump PSV re-seated.", psvNow?"f":"g");
  }
  if(S.psvOpen) S.sumpPsi=Math.max(PSV_CRACK-12,S.sumpPsi-dt*(18+(S.sumpPsi-PSV_CRACK)*0.8));

  if(S.running && S.sumpPsi>155 && S.faultMode==="servoStuckOpen" && !S.fault){
    S.fault=true; S.running=false;
    log("✖ OVERPRESSURE FAULT — servo stuck open/passing, unloader failed to modulate. Sump PSV activated.","f");
  }

  // --- Airend discharge pocket & oil relief valve ---
  if(S.running){
    const pocketTarget=S.sumpPsi*(1.06+0.10*S.inletPos)+6*(S.rpm/RATED_RPM);
    S.airendPsi+=(pocketTarget-S.airendPsi)*Math.min(1,dt*2.5);
  }

  const reliefNow=S.running&&S.airendPsi>RELIEF_CRACK;
  if(reliefNow!==S.reliefOpen){
    S.reliefOpen=reliefNow;
    log(reliefNow?"⚠ OIL RELIEF VALVE LIFTED — high differential at rotor discharge, bypassing to sump."
                 :"Oil relief valve re-seated (normal).", reliefNow?"w":"g");
  }
  if(S.reliefOpen) S.airendPsi=Math.max(S.sumpPsi,S.airendPsi-dt*25);

  // Shutdown blowdown — relief must unseat to evacuate trapped vane pocket
  const wantsBlowdown=!S.running&&S.airendPsi>3;
  const reliefFailedClosed=S.faultMode==="reliefFailClosed";
  const blowNow=wantsBlowdown&&!reliefFailedClosed;

  if(blowNow!==S.reliefBlowdown){
    S.reliefBlowdown=blowNow;
    log(blowNow?"OIL RELIEF VALVE UNSEATED — evacuating trapped oil/air from vane discharge pocket to sump."
               :"Oil relief blowdown complete — valve re-seated, airend pressure reduced.", blowNow?"i":"g");
  }
  if(wantsBlowdown && reliefFailedClosed && !S._reliefFailLogged){
    S._reliefFailLogged=true;
    log("✖ OIL RELIEF FAIL CLOSED — trapped oil/air cannot evacuate. Restart blocked until repaired.","f");
  }
  if(!wantsBlowdown||!reliefFailedClosed)S._reliefFailLogged=false;

  if(S.reliefBlowdown){
    const rate=Math.max(6,S.airendPsi*0.55);
    const dP=Math.min(S.airendPsi,rate*dt);
    S.airendPsi-=dP;
    S.sumpPsi+=dP*0.25;
  }

  // --- Oil release valve (sump bleed on shutdown) ---
  const relNow=!S.running&&S.sumpPsi>8;
  if(relNow!==S.releaseOpen){
    S.releaseOpen=relNow;
    log(relNow?"OIL RELEASE VALVE OPEN — bleeding sump pressure on shutdown."
              :"Oil release valve closed.","i");
  }

  // --- Thermal bypass valve ---
  const tbvTarget=Math.max(0,Math.min(1,(S.oilTemp-TBV_T)/15));
  S.tbvPos+=(tbvTarget-S.tbvPos)*Math.min(1,dt*0.7);

  // --- Temperature ---
  const load=(S.rpm/RATED_RPM)*(0.35+0.65*S.inletPos)*(0.6+S.sumpPsi/160);
  const heatGen=load*14;
  const oilMass=Math.max(0.12,S.oilLevel/70);
  const coolerEffect=S.tbvPos*9*(0.5+0.5*S.rpm/RATED_RPM);
  const ambientLoss=(S.oilTemp-AMBIENT)*0.028*(0.4+0.6*oilMass);
  const oilCooling=(2.2+coolerEffect)*Math.min(1.3,oilMass);
  const instabilityHeat=S.bladeInstability?8:0;
  S.oilTemp+=((heatGen+instabilityHeat)/oilMass-ambientLoss-oilCooling*(S.oilTemp-AMBIENT)/160)*dt;
  S.oilTemp=Math.max(AMBIENT,S.oilTemp);

  // --- Oil leak (from fault menu) ---
  if(S.leak&&S.running) S.oilLevel=Math.max(0,S.oilLevel-dt*0.9);

  S.carryover=S.running&&((S.oilLevel>92&&S.rpm>1200)||(S.oilLevel<20&&S.rpm>900));

  // --- Alarms & trips ---
  const hiT=S.oilTemp>=ALARM_T, lowOil=S.oilLevel<25, carry=S.carryover;
  if(hiT&&!lastAlarm.hiT)log("⚠ ALARM — OIL TEMP 225°F REACHED ("+S.oilTemp.toFixed(0)+"°F)","w");
  if(!hiT&&lastAlarm.hiT)log("Hi-temp alarm cleared.","g");
  if(lowOil&&!lastAlarm.lowOil)log("⚠ ALARM — LOW OIL LEVEL "+S.oilLevel.toFixed(0)+"%","w");
  if(!lowOil&&lastAlarm.lowOil)log("Low oil alarm cleared.","g");
  if(carry&&!lastAlarm.carry)log("⚠ OIL CARRYOVER detected at separator pads!","w");
  lastAlarm={hiT,lowOil,carry};

  if(S.oilTemp>=TRIP_T&&!S.fault){
    S.fault=true; S.running=false;
    log("✖ MACHINE TRIP — HIGH OIL TEMP 235°F. Cool below 235°F then RESET.","f");
  }
  if(S.running&&S.oilLevel<=2&&!S.fault){
    S.fault=true; S.running=false;
    log("✖ MACHINE TRIP — LOSS OF OIL / DRY RUNNING protection.","f");
  }
  if(S.bladeInstability&&S.oilTemp>210&&!S.fault){
    S.fault=true; S.running=false;
    log("✖ MACHINE TRIP — VANE INSTABILITY from vacuum valve failure caused unsafe operation.","f");
  }

  return cfm;
}

// ---------------- Component inspector ----------------
const INFO={
  inletFilter:{n:"Air Inlet Filter",b:[64,140],
    d:"Filters ambient intake air ahead of the unloader. Restriction lowers capacity and increases inlet vacuum.",
    v:()=>`Inlet flow ${(S.inletPos*100).toFixed(0)}% of rated`},
  unloader:{n:"Inlet / Unloader Valve",b:[196,146],
    d:"Inlet throttled by a servo-actuated piston. Air/oil pilot pressure above the servo spring setting strokes the piston to close the inlet and unload the machine.",
    v:()=>`Opening ${(S.inletPos*100).toFixed(0)}% · Pilot ${S.pilotPsi.toFixed(0)} PSI`},
    airend:{n:"Airend — Offset Rotor / Stator",b:[330,86],
    d:"The rotor is offset in the stator bore so the minimum clearance sits at the DISCHARGE port. Sliding vanes are thrown out to the bore wall, forming cells that are largest at suction (blue) and shrink through compression (amber) as they sweep toward discharge (orange). Injected oil seals the vane tips and the clearance line, absorbs heat of compression, and lubricates the bearings.",
    v:()=>`${S.rpm.toFixed(0)} RPM · ${S.oilTemp.toFixed(0)}°F · Pocket ${S.airendPsi.toFixed(0)} PSI · Eccentricity ${ECC} units toward ${DISCHARGE_DEG}°`
        +(S.bladeInstability?" · ⚠ VANE INSTABILITY":"")},
  vacuum:{n:"Vacuum Valve",b:[188,76],
    d:"Opens in deep unload to recirculate a small amount of air and stabilize the vane chamber; also admits atmosphere on stop. If it fails, vanes lose their air cushion and the rotor becomes violently unstable.",
    v:()=>S.bladeInstability?"FAULT — blocked admission, blade instability"
        :S.faultMode==="vacuumFail"?"FAULT ARMED — awaiting unload/stop"
        :S.vacOpen?"OPEN — recirculating / stabilizing":"CLOSED"},
  labyrinth:{n:"Labyrinth",b:[246,94],
    d:"Toothed seal section above the airend. Separates and drains oil carried up with discharge air; drain returns via the oil return valves.",
    v:()=>S.running?"Sealing / draining active":"Static"},
  oilReturn:{n:"Oil Return Valves",b:[372,148],
    d:"Check valves returning collected labyrinth oil back to the injection side of the airend.",
    v:()=>S.running&&S.rpm>100?"Returning oil":"Seated"},
  oilRelief:{n:"Oil Relief Valve",b:[496,150],
    d:"At the rotor discharge port. Lifts at ~150 PSI differential to protect the airend. Also unseats on any shutdown (manual stop or fault) to evacuate the trapped oil/air pocket in the vane section closed to the discharge port. If it fails closed, trapped pressure remains and restart is blocked.",
    v:()=>S.reliefBlowdown?`UNSEATED — blowdown, pocket ${S.airendPsi.toFixed(0)} PSI`
        :S.reliefOpen?`LIFTED — overpressure, pocket ${S.airendPsi.toFixed(0)} PSI`
        :(S.faultMode==="reliefFailClosed"&&S.airendPsi>3)?`FAIL CLOSED — trapped ${S.airendPsi.toFixed(0)} PSI`
        :`SEATED · Pocket ${S.airendPsi.toFixed(0)} PSI`},
  injection:{n:"Oil Injection Port",b:[436,318],
    d:"Filtered, cooled oil enters the compression crescent — seals vane tips, absorbs heat of compression, lubricates bearings.",
    v:()=>`Oil ${S.oilTemp.toFixed(0)}°F · Level ${S.oilLevel.toFixed(0)}%`},
  sump:{n:"Separator / Oil Sump",b:[625,52],
    d:"Receives the air/oil discharge. Pads coalesce oil out of the air; sump pressure drives oil around the circuit without a pump.",
    v:()=>`${S.sumpPsi.toFixed(0)} PSI · Oil ${S.oilLevel.toFixed(0)}% · ${S.oilTemp.toFixed(0)}°F`},
  sight:{n:"Sight Glass",b:[762,214],
    d:"Visual oil level check. Red dashed line = minimum safe level. Below 25% raises the low-oil alarm.",
    v:()=>`Level ${S.oilLevel.toFixed(0)}%${S.oilLevel<25?" · LOW!":""}`},
  mpv:{n:"Minimum Pressure Valve (60 PSI)",b:[622,38],
    d:"Spring-loaded check valve. Holds sump pressure until 60 PSI is achieved so oil circulation is established before air delivers downstream. If stuck open, plant air leaks backward into the sump.",
    v:()=>S.faultMode==="mpvStuckOpen"?`FAULT — stuck open · plant ${S.plantPsi.toFixed(0)} PSI backflow`
        :S.mpvOpen?`OPEN — delivering ${S.dischPsi.toFixed(0)} PSI`
        :`CLOSED — sump ${S.sumpPsi.toFixed(0)} / 60 PSI`},
  psv:{n:"Sump PSV / Safety Relief Valve",b:[724,66],
    d:"Spring-loaded pressure safety valve on the separator/sump. Lifts at ~165 PSI to vent dangerous overpressure. Expected to operate during a servo-stuck-open / failed-unload scenario.",
    v:()=>S.psvOpen?`LIFTED — venting, sump ${S.sumpPsi.toFixed(0)} PSI`
        :`SEATED · Sump ${S.sumpPsi.toFixed(0)} / ${PSV_CRACK} PSI`},
  gauge:{n:"Discharge Gauge (after MPV)",b:[818,44],
    d:"Reads true delivered plant pressure downstream of the MPV — roughly sump pressure minus the valve spring drop.",
    v:()=>`${S.dischPsi.toFixed(0)} PSI delivered · Header ${S.plantPsi.toFixed(0)} PSI`},
  tbv:{n:"Thermal Bypass Valve (190°F)",b:[568,478],
    d:"Wax-element valve. Below 190°F oil bypasses the cooler for fast warm-up and to avoid condensation. Modulates 190–205°F; fully through the cooler above 205°F.",
    v:()=>`${S.tbvPos>0.95?"FULL COOLER":S.tbvPos>0.05?"MODULATING "+(S.tbvPos*100).toFixed(0)+"%":"BYPASS"} · ${S.oilTemp.toFixed(0)}°F`},
  cooler:{n:"Oil Cooler",b:[472,552],
    d:"Rejects heat of compression from the oil before re-injection. Only sees flow when the thermal valve routes through it.",
    v:()=>`Flow ${(S.tbvPos*100).toFixed(0)}% of oil stream`},
  oilFilter:{n:"Oil Filter",b:[306,472],
    d:"Full-flow filtration before the injection header and the servo feed tee.",
    v:()=>S.running?"Filtering — full flow":"Static"},
  oilRelease:{n:"Oil Release Valve",b:[296,344],
    d:"Opens on shutdown to bleed sump pressure down, preventing flooded restarts and allowing safe maintenance.",
    v:()=>S.releaseOpen?`OPEN — bleeding sump (${S.sumpPsi.toFixed(0)} PSI)`:"CLOSED"},
  servo:{n:"Servo Valve — Spring Setpoint",b:[120,532],
    d:"Adjustable spring tension sets regulation pressure. Sump pressure acting against the spring meters the air/oil pilot to the unloader piston. Contamination can make it stick open/passing or stick closed/blocked.",
    v:()=>S.faultMode==="servoStuckOpen"?"FAULT — stuck open/passing, unload control lost"
        :S.faultMode==="servoStuckClosed"?"FAULT — stuck closed/blocked, inlet cannot open"
        :`Setpoint ${S.setpoint} PSI · Pilot out ${S.pilotPsi.toFixed(0)} PSI`},
  pilot:{n:"Servo Pilot Line (Air/Oil Mixture)",b:[80,368],
    d:"Two-phase pilot: amber particles = oil, blue = air. This mixture acts on the unloader piston to modulate the inlet.",
    v:()=>`Pilot pressure ${S.pilotPsi.toFixed(0)} PSI`}
};

(function buildBadges(){
  let html="";
  Object.keys(INFO).forEach((k,i)=>{
    const c=INFO[k];
    html+=`<g class="hot badge" data-c="${k}" transform="translate(${c.b[0]} ${c.b[1]})">
      <circle r="9"/><text y="3">${i+1}</text></g>`;
  });
  $("badges").innerHTML=html;
})();

const tip=$("tip"), scene=$("scene"), card=scene.closest(".card");
let selected=null;
document.querySelectorAll(".hot").forEach(el=>{
  el.addEventListener("mousemove",e=>{
    const c=INFO[el.dataset.c]; if(!c)return;
    tip.innerHTML=`<b>${c.n}</b>${c.d.split(".")[0]}.<br><span class="tv">${c.v()}</span>`;
    const r=card.getBoundingClientRect();
    tip.style.display="block";
    let x=e.clientX-r.left+14, y=e.clientY-r.top+12;
    if(x>r.width-240)x-=260;
    if(y>r.height-90)y-=100;
    tip.style.left=x+"px"; tip.style.top=y+"px";
  });
  el.addEventListener("mouseleave",()=>tip.style.display="none");
  el.addEventListener("click",()=>{
    document.querySelectorAll(".hot.sel").forEach(x=>x.classList.remove("sel"));
    selected=el.dataset.c;
    document.querySelectorAll(`.hot[data-c="${selected}"]`).forEach(x=>x.classList.add("sel"));
    updateDetail();
  });
});
function updateDetail(){
  if(!selected)return;
  const c=INFO[selected];
  $("detail").innerHTML=`<h3>${c.n}</h3><p>${c.d}</p><div class="dv">▸ ${c.v()}</div>`;
}

// ---------------- Render helpers ----------------
function setText(id,txt){const e=$(id); if(e)e.textContent=txt;}
function lamp(id,cls,on){const e=$(id); if(e)e.className="lamp"+(on?" "+cls:"");}

function render(cfm,dt){
  rotorAngle=(rotorAngle + ROT_DIR*S.rpm/60*360*dt*0.06 + 360)%360;
  updateVanes();
  setText("rpmText",S.rpm.toFixed(0)+" RPM");

  // gauges
  $("gPsi").textContent=S.dischPsi.toFixed(0);
  $("gaugePsi").textContent=S.dischPsi.toFixed(0);
  $("gaugePsi").setAttribute("fill",S.dischPsi>S.setpoint+15?"#e8a33d":"#4fc3f7");
  $("gTemp").textContent=S.oilTemp.toFixed(0);
  $("gCfm").textContent=cfm.toFixed(0);
  $("gRpm").textContent=S.rpm.toFixed(0);
  $("bPsi").style.width=Math.min(100,S.dischPsi/160*100)+"%";
  $("bTemp").style.width=Math.min(100,(S.oilTemp-75)/170*100)+"%";
  $("bCfm").style.width=Math.min(100,cfm/RATED_CFM*100)+"%";
  $("bRpm").style.width=Math.min(100,S.rpm/RATED_RPM*100)+"%";
  $("gTemp").className="val"+(S.oilTemp>=TRIP_T?" badv":S.oilTemp>=ALARM_T?" warnv":"");

  // oil level visuals
  const lvlY=436-(S.oilLevel/100)*360;
  $("oilBody").setAttribute("y",lvlY);
  $("oilBody").setAttribute("height",436-lvlY);
  const wob=S.running?Math.sin(S.time*4)*3:0;
  $("oilWave").setAttribute("d",`M524 ${lvlY} q25 ${-4+wob} 50 0 t50 0 t50 0 t52 0 v10 h-202 z`);
  const sgY=418-(S.oilLevel/100)*196;
  $("sightOil").setAttribute("y",sgY);
  $("sightOil").setAttribute("height",418-sgY);
  $("sightOil").setAttribute("fill",S.oilTemp>=ALARM_T?"#e06a2a":"#c98a35");
  setText("oilLevelText","OIL "+S.oilLevel.toFixed(0)+"%");
  $("oilVal").textContent=S.oilLevel.toFixed(0);
  setText("sumpPsiText",S.sumpPsi.toFixed(0)+" PSI");

  // MPV
  $("mpvBall").setAttribute("fill",S.faultMode==="mpvStuckOpen"?"#e8a33d":S.mpvOpen?"#3ddc84":"#ff5252");
  $("mpvBall").setAttribute("cy",S.mpvOpen?52:60);

  // thermal valve
  $("tbvFlap").setAttribute("transform",`rotate(${-90+S.tbvPos*90} 545 500)`);
  $("tbvFlap").setAttribute("stroke",S.tbvPos>0.5?"#3ddc84":"#e8a33d");
  setText("tbvText",(S.tbvPos>0.95?"OPEN":S.tbvPos>0.05?"MODULATING":"BYPASS")+" · "+S.oilTemp.toFixed(0)+"°F");

  // inlet / unloader piston
  $("inletPlate").setAttribute("height",4+S.inletPos*30);
  $("inletPlate").setAttribute("fill",S.inletPos>0.9?"#3ddc84":S.inletPos>0.2?"#e8a33d":"#ff5252");
  setText("inletText",(S.inletPos*100).toFixed(0)+"% OPEN");
  $("unloaderPiston").setAttribute("y",240-(1-S.inletPos)*14);
  setText("pilotPsiText","PILOT "+S.pilotPsi.toFixed(0)+" PSI");
  $("pilotLine").setAttribute("stroke",S.pilotPsi>8?"#a8752f":"#4a3a22");
  $("pilotLine").setAttribute("stroke-width",S.pilotPsi>8?7:5);

  // vacuum valve
  $("vacBall").setAttribute("fill",
    S.bladeInstability?"#ff5252":S.faultMode==="vacuumFail"?"#e8a33d":S.vacOpen?"#3ddc84":"#ff5252");
  setText("vacText",S.bladeInstability?"FAULT · BLOCKED":S.faultMode==="vacuumFail"?"FAULT ARMED":S.vacOpen?"OPEN · VACUUM":"CLOSED");

  // oil release
  $("releaseDot").setAttribute("fill",S.releaseOpen?"#3ddc84":"#3a4a63");
  setText("releaseText",S.releaseOpen?"OPEN · BLEEDING":"CLOSED");

  // oil relief (+ fail-closed indication)
  const reliefFailed=S.faultMode==="reliefFailClosed"&&S.airendPsi>3&&!S.running;
  $("reliefDot").setAttribute("fill",
    reliefFailed?"#ff5252":S.reliefBlowdown?"#e8a33d":S.reliefOpen?"#ff5252":"#3a4a63");
  setText("reliefText",
    reliefFailed?"FAIL CLOSED · TRAPPED":S.reliefBlowdown?"UNSEATED · BLOWDOWN":S.reliefOpen?"LIFTED":"SEATED");
  const reliefActive=S.reliefOpen||S.reliefBlowdown;
  $("reliefBypass").setAttribute("opacity",reliefActive?0.75:0.15);
  $("reliefBypass").setAttribute("stroke",S.reliefBlowdown?"#e8a33d":"#b97a2a");

  // sump PSV
  $("psvDot").setAttribute("fill",S.psvOpen?"#ff5252":"#3a4a63");
  $("psvDot").setAttribute("r",S.psvOpen?9:7);
  $("psvVentPath").setAttribute("opacity",S.psvOpen?0.85:0.18);
  $("psvVentPath").setAttribute("stroke-width",S.psvOpen?9:7);
  $("psvLabel").style.display=S.psvOpen?"":"none";

  // blade instability animation
  $("airendAssembly").classList.toggle("vibe",S.bladeInstability);
  $("bladeWarning").style.display=S.bladeInstability?"":"none";

  $("oilRetDot").setAttribute("fill",S.running?"#d99a45":"#3a4a63");
  $("heatHalo").setAttribute("opacity",Math.max(0,Math.min(1,(S.oilTemp-150)/90)));

  // annunciator
  lamp("alPower",S.running?"ok":"",S.running);
  lamp("alMpv",S.faultMode==="mpvStuckOpen"?"warn":S.mpvOpen?"ok":"",S.mpvOpen||S.faultMode==="mpvStuckOpen");
  lamp("alTbv",S.tbvPos>0.5?"ok":"",S.tbvPos>0.5);
  lamp("alUnload",S.running&&S.inletPos<0.9?"warn":"",S.running&&S.inletPos<0.9);
  lamp("alVac",S.vacOpen?"ok":"",S.vacOpen);
  lamp("alRelease",S.releaseOpen?"ok":"",S.releaseOpen);
  lamp("alReliefBlow",S.reliefBlowdown?"warn":"",S.reliefBlowdown);
  lamp("alLowOil",S.oilLevel<25?"warn":"",S.oilLevel<25);
  lamp("alHiT",S.oilTemp>=ALARM_T?"warn":"",S.oilTemp>=ALARM_T);
  lamp("alTrip",S.fault?"trip":"",S.fault);
  lamp("alCarry",S.carryover?"warn":"",S.carryover);
  lamp("alAirend",S.airendPsi>10?"warn":"",S.airendPsi>10);
  lamp("alPSV",S.psvOpen?"trip":"",S.psvOpen);
  const overP=S.faultMode==="servoStuckOpen"&&(S.sumpPsi>145||S.fault);
  lamp("alOverP",overP?"trip":"",overP);
  const servoF=S.faultMode==="servoStuckOpen"||S.faultMode==="servoStuckClosed";
  lamp("alServo",servoF?"warn":"",servoF);
  lamp("alVacFault",S.bladeInstability?"trip":S.faultMode==="vacuumFail"?"warn":"",S.bladeInstability||S.faultMode==="vacuumFail");
  lamp("alMPVF",S.faultMode==="mpvStuckOpen"?"warn":"",S.faultMode==="mpvStuckOpen");
  const reliefF=S.faultMode==="reliefFailClosed";
  lamp("alReliefFault",reliefF&&S.airendPsi>3?"trip":reliefF?"warn":"",reliefF);

  // status pill
  const pill=$("statusPill");
  if(S.bladeInstability){ pill.className="st-fault"; pill.textContent="FAULT — BLADE INSTABILITY"; }
  else if(S.fault){ pill.className="st-fault"; pill.textContent="FAULT — LOCKED OUT"; }
  else if(S.running){
    pill.className="st-run";
    pill.textContent=S.vacOpen?"RUNNING · UNLOADED (VACUUM)":S.inletPos<0.9?"RUNNING · MODULATING":"RUNNING · LOADED";
  }
  else if(S.reliefBlowdown||S.releaseOpen){ pill.className="st-stop"; pill.textContent="STOPPED · BLOWING DOWN"; }
  else { pill.className="st-stop"; pill.textContent="STOPPED"; }

  $("btnStart").disabled=S.running||S.fault;
  updateDetail();
}

// ---------------- Trend chart ----------------
const trend=$("trend"), tctx=trend.getContext("2d");
const hist=[], HIST_MAX=260;
function drawTrend(){
  const W=trend.width,H=trend.height;
  tctx.clearRect(0,0,W,H);
  const y=(v,max)=>H-(v/max)*H;
  tctx.strokeStyle="#22304a"; tctx.lineWidth=1;
  for(let i=1;i<4;i++){tctx.beginPath();tctx.moveTo(0,H*i/4);tctx.lineTo(W,H*i/4);tctx.stroke();}
  [[ALARM_T,"#ff9d5c"],[TRIP_T,"#ff5252"]].forEach(([v,c])=>{
    tctx.strokeStyle=c;tctx.setLineDash([4,4]);tctx.beginPath();
    tctx.moveTo(0,y(v,260));tctx.lineTo(W,y(v,260));tctx.stroke();tctx.setLineDash([]);
  });
  tctx.strokeStyle="#e8a33d";tctx.setLineDash([2,5]);tctx.beginPath();
  tctx.moveTo(0,y(S.setpoint,260));tctx.lineTo(W,y(S.setpoint,260));tctx.stroke();tctx.setLineDash([]);
  [["psi","#4fc3f7"],["temp","#ff7043"]].forEach(([key,c])=>{
    tctx.strokeStyle=c;tctx.lineWidth=1.6;tctx.beginPath();
    hist.forEach((h,i)=>{
      const px=i/(HIST_MAX-1)*W, py=y(h[key],260);
      i?tctx.lineTo(px,py):tctx.moveTo(px,py);
    });
    tctx.stroke();
  });
}

// ---------------- Main loop ----------------
let last=performance.now(), histTimer=0;
function loop(now){
  const dt=Math.min(0.1,(now-last)/1000); last=now;
  const cfm=physics(dt);
  updateParticles(dt);
  render(cfm,dt);
  histTimer+=dt;
  if(histTimer>0.35){
    histTimer=0;
    hist.push({psi:S.dischPsi,temp:S.oilTemp});
    if(hist.length>HIST_MAX)hist.shift();
    drawTrend();
  }
  requestAnimationFrame(loop);
}

// ---------------- Init ----------------
drawSpring();
setFault("none");
log("Simulator ready. Hover numbered components for info; click to pin details.","i");
log("Fault scenarios are hidden under FAULT INJECTION / MAINTENANCE SCENARIOS.","i");
requestAnimationFrame(loop);