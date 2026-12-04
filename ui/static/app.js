document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-copy]");
  if (!button) return;
  const text = button.getAttribute("data-copy");
  if (!text) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      // Clipboard API is unavailable on plain HTTP LAN addresses.
      const field = document.createElement("textarea");
      field.value = text;
      field.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.append(field);
      field.select();
      const copied = document.execCommand("copy");
      field.remove();
      button.focus();
      if (!copied) throw new Error("clipboard unavailable");
    }
    const old = button.textContent;
    button.textContent = "已复制";
    setTimeout(() => { button.textContent = old; }, 1200);
    showToast("地址已复制");
  } catch (err) {
    showToast("复制失败，请选中地址后手动复制");
  }
});

document.addEventListener("submit", (event) => {
  const form = event.target;
  const confirmText =
    (event.submitter && event.submitter.getAttribute("data-confirm")) ||
    form.getAttribute("data-confirm");
  if (confirmText && !window.confirm(confirmText)) {
    event.preventDefault();
    return;
  }
  if (form.matches("[data-profile-channel-picker]")) {
    event.preventDefault();
    const modal = form.closest(".modal");
    if (!modal._channels) return;
    const selected = new Set([...form.querySelectorAll('input[name="channel_ids"]:checked')].map(box => box.value));
    const container = document.querySelector("[data-profile-channels]");
    container.replaceChildren();
    for (const channel of modal._channels.filter(channel => selected.has(String(channel.id)))) {
      const chip = document.createElement("span");
      chip.className = "chip";
      const name = document.createElement("span");
      name.textContent = channel.name;
      const input = document.createElement("input");
      input.type = "hidden";
      input.name = "channel_ids";
      input.value = channel.id;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "chip-x";
      remove.setAttribute("data-profile-channel-remove", "");
      remove.title = `移除${channel.name}`;
      remove.textContent = "×";
      chip.append(name, input, remove);
      container.append(chip);
    }
    updateProfileChannelSelection();
    closeModal(modal);
    return;
  }
  const pending = event.submitter?.closest("[data-submit-pending]");
  if (pending) {
    if (form.dataset.submitting) {
      event.preventDefault();
      return;
    }
    form.dataset.submitting = "true";
    pending.disabled = true;
    pending.textContent = pending.dataset.submitPending;
  }
});

function updateProfileChannelSelection() {
  const container = document.querySelector("[data-profile-channels]");
  if (!container) return;
  const selected = container.querySelectorAll('input[name="channel_ids"]').length;
  document.querySelector("[data-profile-channels-empty]").hidden = selected > 0;
  document.querySelector("[data-profile-clear-row]").hidden = selected === 0;
}

function randomAccessToken() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let token;
  do {
    token = "";
    while (token.length < 32) {
      for (const byte of crypto.getRandomValues(new Uint8Array(64))) {
        if (byte < 248) token += alphabet[byte % alphabet.length];
        if (token.length === 32) break;
      }
    }
  } while (!/[A-Za-z]/.test(token) || !/[0-9]/.test(token));
  return token;
}

function selectedMultiOptions(select) {
  return [...select.querySelectorAll(".multi-select-option")].filter(
    option => option.querySelector('input[type="checkbox"]').checked
  );
}

function updateMultiSelect(select) {
  const selected = selectedMultiOptions(select);
  const names = selected.map(option => option.querySelector("[data-option-label]").textContent.trim());
  const summary = select.querySelector("[data-selected-summary]");
  const fullText = names.join("、");
  select.querySelector("summary").title = fullText || select.dataset.placeholder;
  summary.textContent = fullText || select.dataset.placeholder;
  if (names.length && summary.clientWidth > 0 && summary.scrollWidth > summary.clientWidth) {
    const suffix = names.length > 1 ? `等 ${names.length} 项` : "";
    let visible = names.length - 1;
    while (visible > 0) {
      summary.textContent = names.slice(0, visible).join("、") + suffix;
      if (summary.scrollWidth <= summary.clientWidth) break;
      visible--;
    }
    if (!visible) {
      const characters = Array.from(names[0]);
      do {
        characters.pop();
        summary.textContent = characters.join("") + "…" + suffix;
      } while (characters.length && summary.scrollWidth > summary.clientWidth);
    }
  }
  if (select.hasAttribute("data-multi-ordered")) {
    select.querySelectorAll(".multi-select-option").forEach(option => {
      const index = selected.indexOf(option);
      option.querySelector(".multi-select-reorder").hidden = index < 0;
      option.querySelector('[data-multi-move="-1"]').disabled = index <= 0;
      option.querySelector('[data-multi-move="1"]').disabled = index < 0 || index === selected.length - 1;
    });
  }
}

const multiSelects = [...document.querySelectorAll("[data-multi-select]")];
multiSelects.forEach(updateMultiSelect);
if (multiSelects.length) {
  const observer = new ResizeObserver(entries => {
    entries.forEach(entry => updateMultiSelect(entry.target.closest("[data-multi-select]")));
  });
  multiSelects.forEach(select => observer.observe(select.querySelector("[data-selected-summary]")));
  document.fonts?.ready.then(() => multiSelects.forEach(updateMultiSelect));
}

document.addEventListener("change", (event) => {
  if (event.target.matches("[data-page-size]")) {
    event.target.form.elements.page.value = "1";
    event.target.form.requestSubmit();
  }
  const multiSelect = event.target.closest("[data-multi-select]");
  if (multiSelect) {
    if (multiSelect.hasAttribute("data-multi-ordered") && event.target.type === "checkbox") {
      const row = event.target.closest(".multi-select-option");
      const list = row.parentElement;
      if (event.target.checked) {
        const previous = selectedMultiOptions(multiSelect).filter(option => option !== row).at(-1);
        if (previous) previous.after(row);
        else list.prepend(row);
      } else {
        list.append(row);
      }
    }
    updateMultiSelect(multiSelect);
  }
  if (event.target.matches("[data-review-check-all]")) {
    document.querySelectorAll('input.review-select[form="review-batch-form"]').forEach(box => { box.checked = event.target.checked; });
    updatePendingSelection();
  } else if (event.target.matches(".review-select")) {
    updatePendingSelection();
  }
  if (event.target.id === "review-merge-target") {
    loadReviewMerge(event.target.closest(".modal"), event.target.value);
  }
  if (event.target.matches('#review-incoming-lines input[name="stream_ids"]')) updateReviewMergeCount();
  const select = event.target.closest("[data-autosubmit]");
  if (select) select.form.submit();
  const channelBox = event.target.closest('#channel-list input[name="channel_ids"]');
  if (channelBox) updateChannelCount(channelBox.closest(".modal"));

  const checkAll = event.target.closest("[data-check-all]");
  if (checkAll) {
    document.querySelectorAll('input.channel-select[form="channel-batch-form"]').forEach((box) => {
      box.checked = checkAll.checked;
    });
    updateBulkSelection();
  } else if (event.target.closest(".channel-select")) {
    updateBulkSelection();
  }

  if (event.target.id === "play-stream") {
    const channel = playChannels[currentPlayIndex];
    if (channel) playStream(channel, Number(event.target.value));
  }
});

document.addEventListener("input", (event) => {
  if (event.target.matches("[data-multi-search]")) {
    const select = event.target.closest("[data-multi-select]");
    const query = event.target.value.trim().toLowerCase();
    const options = [...select.querySelectorAll("[data-option-search]")];
    options.forEach(option => { option.hidden = !option.dataset.optionSearch.includes(query); });
    select.querySelector("[data-multi-empty]").hidden = options.some(option => !option.hidden);
    return;
  }
  if (event.target.id !== "channel-search") return;
  const modal = event.target.closest(".modal");
  if (!modal) return;
  const query = event.target.value.trim().toLowerCase();
  modal.querySelectorAll(".channel-option").forEach((row) => {
    row.hidden = Boolean(query) && !row.dataset.search.includes(query);
  });
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  document.querySelectorAll("[data-multi-select][open]").forEach(select => { select.open = false; });
  document.querySelectorAll(".modal:not([hidden])").forEach(closeModal);
});

document.addEventListener("click", async (event) => {
  const tokenButton = event.target.closest("[data-generate-token]");
  if (tokenButton) {
    const input = tokenButton.closest(".input-action").querySelector('input[name="access_token"]');
    try {
      input.value = randomAccessToken();
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.focus();
    } catch {
      showToast("生成失败，请刷新页面后重试");
    }
    return;
  }
  const removeChannel = event.target.closest("[data-profile-channel-remove]");
  if (removeChannel) {
    removeChannel.closest(".chip").remove();
    updateProfileChannelSelection();
    return;
  }
  if (event.target.closest("[data-profile-channels-clear]")) {
    document.querySelector("[data-profile-channels]").replaceChildren();
    updateProfileChannelSelection();
    return;
  }
  document.querySelectorAll("[data-multi-select][open]").forEach(select => {
    if (!select.contains(event.target)) select.open = false;
  });
  const clear = event.target.closest("[data-multi-clear]");
  if (clear) {
    const select = clear.closest("[data-multi-select]");
    select.querySelectorAll('input[type="checkbox"]').forEach(box => { box.checked = false; });
    updateMultiSelect(select);
    return;
  }
  const move = event.target.closest("[data-multi-move]");
  if (move) {
    const select = move.closest("[data-multi-select]");
    const selected = selectedMultiOptions(select);
    const row = move.closest(".multi-select-option");
    const direction = Number(move.dataset.multiMove);
    const neighbour = selected[selected.indexOf(row) + direction];
    if (neighbour) {
      if (direction < 0) neighbour.before(row);
      else neighbour.after(row);
      updateMultiSelect(select);
      move.focus();
    }
    return;
  }
  const reviewOpener = event.target.closest("[data-review-open]");
  if (reviewOpener) {
    const modal = document.getElementById("review-merge-modal");
    const deleting = reviewOpener.dataset.reviewMode === "delete";
    modal.dataset.mode = deleting ? "delete" : "merge";
    modal.dataset.reviewUrl = `/_admin/review/${reviewOpener.dataset.reviewOpen}/merge-options`;
    const form = modal.querySelector("form");
    form.action = `/_admin/review/${reviewOpener.dataset.reviewOpen}/${deleting ? "streams/delete" : "merge"}`;
    if (deleting) form.dataset.confirm = "永久删除勾选的待确认线路？此操作无法恢复。删除全部线路后会清理空的待确认频道，正式频道不受影响。";
    else form.removeAttribute("data-confirm");
    modal.querySelector("#review-modal-title").textContent = deleting ? "管理待确认线路" : "选择要合并的线路";
    modal.querySelector("#review-target-tools").hidden = deleting;
    modal.querySelector("#review-existing-panel").hidden = deleting;
    modal.querySelector("#review-merge-target").required = !deleting;
    modal.querySelector("#review-select-all").textContent = deleting ? "全选待确认线路" : "全选可合并线路";
    const submit = modal.querySelector("#review-merge-submit");
    submit.textContent = deleting ? "永久删除所选线路" : "合并所选线路";
    submit.classList.toggle("danger", deleting);
    submit.classList.toggle("primary", !deleting);
    openModal(modal);
    await loadReviewMerge(modal, reviewOpener.dataset.targetId || "");
    return;
  }
  if (event.target.closest("#review-select-all")) {
    const boxes = [...document.querySelectorAll('#review-incoming-lines input:not(:disabled)')];
    const checked = !boxes.length || boxes.every(box => box.checked);
    boxes.forEach(box => { box.checked = !checked; });
    updateReviewMergeCount();
    return;
  }
  const opener = event.target.closest("[data-modal-open]");
  if (opener) {
    const modal = document.getElementById(opener.getAttribute("data-modal-open"));
    if (modal) {
      openModal(modal);
      if (modal.id === "channel-modal") await loadChannelOptions(modal);
    }
    return;
  }

  const closer = event.target.closest("[data-modal-close]");
  if (closer) {
    closeModal(closer.closest(".modal"));
    return;
  }

  const channelButton = event.target.closest(".play-channel");
  if (channelButton) {
    openPlayChannel(Number(channelButton.dataset.channelIndex));
  }
});

function openModal(modal) {
  if (!modal) return;
  modal.hidden = false;
  modal._opener = document.activeElement;
  const box = modal.querySelector(".modal-box");
  if (box) {
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    const title = box.querySelector("h2, h3");
    if (title) {
      title.id = title.id || `${modal.id}-title`;
      box.setAttribute("aria-labelledby", title.id);
    }
  }
  document.body.classList.add("modal-open");
  const search = modal.querySelector("#channel-search");
  if (search) {
    setTimeout(() => search.focus(), 30);
  }
}

function closeModal(modal) {
  if (!modal) return;
  modal.hidden = true;
  if (modal._opener && modal._opener.isConnected) modal._opener.focus();
  if (!document.querySelector(".modal:not([hidden])")) {
    document.body.classList.remove("modal-open");
  }
}

let reviewMergeRequest = 0;
function updatePendingSelection() {
  const boxes = [...document.querySelectorAll('input.review-select[form="review-batch-form"]')];
  const selected = boxes.filter(box => box.checked).length;
  document.querySelectorAll("[data-review-count]").forEach(counter => { counter.textContent = selected; });
  document.querySelectorAll("[data-review-batch-action]").forEach(button => { button.disabled = !selected; });
  const all = document.querySelector("[data-review-check-all]");
  if (all) {
    all.checked = boxes.length > 0 && selected === boxes.length;
    all.indeterminate = selected > 0 && selected < boxes.length;
  }
}
updatePendingSelection();

async function loadReviewMerge(modal, targetID) {
  const requestID = ++reviewMergeRequest;
  const deleting = modal.dataset.mode === "delete";
  const targetSelect = modal.querySelector("#review-merge-target");
  const notice = modal.querySelector("#review-merge-notice");
  const incoming = modal.querySelector("#review-incoming-lines");
  const existing = modal.querySelector("#review-existing-lines");
  targetSelect.disabled = true;
  modal.querySelector("#review-merge-submit").disabled = true;
  modal.querySelector("#review-select-all").disabled = true;
  incoming.replaceChildren();
  existing.replaceChildren();
  notice.textContent = "加载双方线路中…";
  try {
    const url = new URL(modal.dataset.reviewUrl, location.origin);
    if (targetID) url.searchParams.set("target_id", targetID);
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store", headers: {Accept: "application/json"} });
    const data = await response.json();
    if (requestID !== reviewMergeRequest) return;
    if (!response.ok || data.error || data.detail) throw new Error(data.error || data.detail || "线路加载失败");
    targetSelect.replaceChildren(new Option("请选择正式频道", ""));
    for (const channel of data.targets) targetSelect.add(new Option(`${channel.chno == null ? "未设台号" : "台号 " + channel.chno} · ${channel.name} · ${channel.group_name ?? "未分组"}`, channel.id));
    targetSelect.value = data.target ? String(data.target.id) : "";
    targetSelect.disabled = deleting;
    modal.querySelector("#review-merge-subtitle").textContent = `待确认：${data.pending.name}。${deleting ? "勾选不需要的线路后删除。" : "请选择要并入正式频道的线路。"}`;
    modal.querySelector("#review-incoming-title").textContent = `待确认线路（${data.incoming.length}）`;
    modal.querySelector("#review-existing-title").textContent = data.target ? `${data.target.name} · 已有线路（${data.existing.length}）` : "目标已有线路";
    renderReviewLines(incoming, data.incoming, true, deleting || !!data.target, deleting);
    renderReviewLines(existing, data.existing, false, !!data.target);
    notice.textContent = deleting ? "只永久删除勾选的待确认线路，正式频道不受影响。源重新导入时条目可能再次出现。" : data.target ? "只移动勾选的线路；未选线路继续待确认。与目标重复的线路不可重复合并。" : data.targets.length ? "先选择正式目标频道，再对照并勾选线路。" : "正式频道库为空，请先将频道确认为新频道。";
    modal.querySelector("#review-select-all").disabled = !deleting && !data.target;
    updateReviewMergeCount();
  } catch (error) {
    if (requestID !== reviewMergeRequest) return;
    notice.textContent = `${error.message}，请关闭后重试。`;
    modal.querySelector("#review-merge-count").textContent = "加载失败，未更改任何线路。";
  }
}

function renderReviewLines(container, lines, selectable, hasTarget, deleting = false) {
  if (!lines.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = selectable ? "没有待确认线路。" : hasTarget ? "该正式频道暂无线路。" : "选择目标后显示其当前线路。";
    container.append(empty);
  }
  for (const line of lines) {
    const row = document.createElement(selectable ? "label" : "div");
    row.className = "review-line";
    if (selectable) {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.name = "stream_ids";
      box.value = line.id;
      box.disabled = !hasTarget || (!deleting && line.duplicate);
      box.setAttribute("aria-label", `${deleting ? "删除" : "合并"}线路 ${line.id}：${line.name || line.source}`);
      row.append(box);
    }
    const content = document.createElement("div");
    content.className = "review-line-info";
    const title = document.createElement("strong");
    title.textContent = `${line.source} · #${line.id}`;
    const url = document.createElement("code");
    url.textContent = line.url;
    const meta = document.createElement("span");
    meta.className = "muted small";
    meta.textContent = `${line.network} · ${line.carrier} · ${line.region || "未标记地区"}${line.is_default ? " · 默认线路" : ""}${!line.enabled ? " · 已失效" : ""}${line.excluded ? " · 已排除" : ""}${line.duplicate ? " · 目标已存在" : ""}`;
    content.append(title, url, meta);
    if (line.options?.length) {
      const options = document.createElement("code");
      options.textContent = line.options.join(" · ");
      content.append(options);
    }
    row.append(content);
    container.append(row);
  }
}

function updateReviewMergeCount() {
  const modal = document.getElementById("review-merge-modal");
  if (!modal) return;
  const chosen = modal.querySelectorAll('input[name="stream_ids"]:checked').length;
  const total = modal.querySelectorAll('input[name="stream_ids"]').length;
  const deleting = modal.dataset.mode === "delete";
  modal.querySelector("#review-merge-count").textContent = `已选 ${chosen} / ${total} 条；${deleting ? "删除全部线路会清理空频道。" : "未选线路继续待确认。"}`;
  modal.querySelector("#review-merge-submit").disabled = !chosen || (!deleting && !modal.querySelector("#review-merge-target").value);
}

async function loadChannelOptions(modal) {
  const list = modal.querySelector("#channel-list");
  const count = modal.querySelector("#channel-count");
  if (!list) return;
  modal._channels = null;
  const apply = modal.querySelector('[data-profile-channel-picker] button[type="submit"]');
  if (apply) apply.disabled = true;
  list.innerHTML = '<p class="muted small">加载中…</p>';
  if (count) count.textContent = "";
  modal.querySelectorAll(".channel-option").forEach((row) => row.remove());

  let data;
  try {
    const response = await fetch(modal.dataset.optionsUrl, {
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    data = await response.json();
  } catch (err) {
    list.innerHTML = "";
    const note = document.createElement("p");
    note.className = "muted small";
    note.textContent = "加载频道失败，请刷新页面后重试。";
    list.append(note);
    return;
  }

  if (data.error) {
    list.innerHTML = "";
    const note = document.createElement("p");
    note.className = "muted small";
    note.textContent = data.error;
    list.append(note);
    return;
  }

  const pendingChannels = document.querySelector("[data-profile-channels]");
  const selected = new Set(pendingChannels
    ? [...pendingChannels.querySelectorAll('input[name="channel_ids"]')].map(input => input.value)
    : (data.selected || []).map(String));
  modal._channels = data.channels || [];
  if (apply) apply.disabled = false;
  list.innerHTML = "";
  if (!data.channels || !data.channels.length) {
    const note = document.createElement("p");
    note.className = "muted small";
    note.textContent = "还没有已确认的频道。请先到「待确认」页确认频道，再回来选择。";
    list.append(note);
    if (count) count.textContent = "已选 0 / 共 0";
    return;
  }

  data.channels.forEach((channel) => {
    const label = document.createElement("label");
    label.className = "channel-option";
    label.dataset.search = `${channel.chno ?? ''} ${channel.name} ${channel.key} ${channel.group}`.toLowerCase();

    const box = document.createElement("input");
    box.type = "checkbox";
    box.name = "channel_ids";
    box.value = String(channel.id);
    box.checked = selected.has(String(channel.id));

    const number = document.createElement("span");
    number.className = "channel-chno";
    number.textContent = channel.chno != null ? String(channel.chno) : "—";
    number.title = channel.chno != null ? `台号 ${channel.chno}` : "未设置台号";
    number.setAttribute("aria-label", number.title);
    if (channel.chno == null) number.classList.add("is-empty");

    const logo = document.createElement("span");
    logo.className = "channel-logo channel-picker-logo";
    logo.setAttribute("aria-hidden", "true");
    const fallback = document.createElement("span");
    fallback.className = "logo-fallback";
    fallback.textContent = "TV";
    logo.append(fallback);
    let logoImage = null;
    if (channel.logo) {
      logoImage = document.createElement("img");
      logoImage.setAttribute("data-channel-logo", "");
      logoImage.alt = "";
      logoImage.loading = "lazy";
      logoImage.decoding = "async";
      logoImage.referrerPolicy = "no-referrer";
      logoImage.src = channel.logo;
      logo.append(logoImage);
    }

    const name = document.createElement("span");
    name.className = "channel-name";
    name.textContent = channel.name;

    const meta = document.createElement("span");
    meta.className = "channel-meta";
    meta.textContent = `${channel.group} · ${channel.key}`;

    label.append(box, number, logo, name);
    if (channel.adult) {
      const badge = document.createElement("span");
      badge.className = "badge bad";
      badge.textContent = "成人";
      label.append(badge);
    }
    label.append(meta);
    list.append(label);
    if (logoImage?.complete) updateChannelLogo(logoImage);
  });

  const search = modal.querySelector("#channel-search");
  if (search) search.value = "";
  updateChannelCount(modal);
}

function updateChannelCount(modal) {
  if (!modal) return;
  const count = modal.querySelector("#channel-count");
  if (!count) return;
  const boxes = modal.querySelectorAll('#channel-list input[name="channel_ids"]');
  const checked = Array.from(boxes).filter((box) => box.checked).length;
  count.textContent = `已选 ${checked} / 共 ${boxes.length}`;
}

function updateBulkSelection() {
  const form = document.getElementById("channel-batch-form");
  if (!form) return;
  const boxes = Array.from(
    document.querySelectorAll('input.channel-select[form="channel-batch-form"]')
  );
  const selected = boxes.filter((box) => box.checked);
  const count = form.querySelector("[data-bulk-count]");
  if (count) count.textContent = String(selected.length);
  boxes.forEach((box) => {
    const row = box.closest("tr");
    if (row) row.classList.toggle("selected", box.checked);
  });
  const checkAll = document.querySelector("[data-check-all]");
  if (checkAll) {
    checkAll.checked = boxes.length > 0 && selected.length === boxes.length;
    checkAll.indeterminate = selected.length > 0 && selected.length < boxes.length;
  }
  form.querySelectorAll("[data-bulk-action]").forEach((button) => {
    button.disabled = selected.length === 0;
  });
}

if (document.getElementById("channel-batch-form")) updateBulkSelection();

let playChannels = [];
let currentPlayIndex = -1;
let hlsPlayer = null;

const playDataElement = document.getElementById("play-data");
if (playDataElement) {
  try {
    playChannels = JSON.parse(playDataElement.textContent || "[]");
  } catch (err) {
    playChannels = [];
  }
}

function openPlayChannel(index) {
  const channel = playChannels[index];
  if (!channel) return;
  currentPlayIndex = index;

  const title = document.getElementById("play-title");
  const subtitle = document.getElementById("play-subtitle");
  const badge = document.getElementById("play-badge");
  const select = document.getElementById("play-stream");
  const idle = document.getElementById("play-idle");
  const copy = document.getElementById("play-copy");
  const external = document.getElementById("play-external");

  if (title) title.textContent = channel.name;
  const logoBox = document.getElementById("play-current-logo");
  const logoImage = document.getElementById("play-current-logo-image");
  if (logoBox && logoImage) {
    logoBox.hidden = false;
    logoBox.classList.remove("logo-ready");
    logoImage.hidden = !channel.logo;
    if (channel.logo) {
      logoImage.src = channel.logo;
      if (logoImage.complete && logoImage.naturalWidth > 0) logoBox.classList.add("logo-ready");
    } else {
      logoImage.removeAttribute("src");
    }
  }
  if (subtitle) {
    subtitle.textContent = `频道分组：${channel.group} · ${channel.streams.length} 条线路`;
  }
  if (badge) {
    badge.querySelector('.channel-number-value').textContent = channel.chno != null ? String(channel.chno) : "—";
    badge.setAttribute("aria-label", channel.chno != null ? `台号 ${channel.chno}` : "未设置台号");
    badge.hidden = false;
  }
  if (idle) idle.hidden = true;
  if (copy) copy.disabled = false;
  if (external) external.hidden = false;

  if (select) {
    select.innerHTML = "";
    select.disabled = false;
    channel.streams.forEach((stream, streamIndex) => {
      const option = document.createElement("option");
      option.value = String(streamIndex);
      const parts = [`线路 ${streamIndex + 1}`];
      if (stream.network) parts.push(stream.network);
      if (stream.carrier) parts.push(stream.carrier);
      if (stream.is_default) parts.push("默认");
      option.textContent = parts.join(" · ");
      select.append(option);
    });
  }

  document.querySelectorAll(".play-channel").forEach((item) => {
    item.classList.toggle("active", Number(item.dataset.channelIndex) === index);
  });
  const active = document.querySelector(`.play-channel[data-channel-index="${index}"]`);
  if (active) active.scrollIntoView({ block: "nearest", behavior: "smooth" });

  playStream(channel, 0);
}

function playStream(channel, streamIndex) {
  const video = document.getElementById("play-video");
  const message = document.getElementById("play-message");
  const copy = document.getElementById("play-copy");
  const external = document.getElementById("play-external");
  const select = document.getElementById("play-stream");
  if (!video) return;

  resetPlayer();
  if (select) select.value = String(streamIndex);
  const stream = channel.streams[streamIndex];
  if (!stream || !stream.url) {
    setPlayerMessage(message, "这个频道没有可用线路。");
    if (copy) copy.disabled = true;
    if (external) {
      external.hidden = true;
      external.removeAttribute("href");
    }
    return;
  }

  if (copy) {
    copy.disabled = false;
    copy.setAttribute("data-copy", stream.url);
  }
  if (external) {
    external.hidden = false;
    external.href = stream.url;
  }

  const url = stream.url;
  const isHttp = /^https?:\/\//i.test(url);
  const isHls = /\.m3u8(?:[?#]|$)/i.test(url) || /[?&](?:type|format)=m3u8/i.test(url);

  if (!isHttp) {
    setPlayerMessage(
      message,
      "该线路不是 HTTP(S) 协议，浏览器无法直接播放。请复制地址，用 VLC / PotPlayer 等外部播放器打开。"
    );
    return;
  }

  if (isHls) {
    const proxyUrl = playDataElement?.dataset.proxyEnabled === "0" ? url : `/_admin/play/proxy?url=${encodeURIComponent(url)}`;
    if (window.Hls && window.Hls.isSupported()) {
      hlsPlayer = new window.Hls({ enableWorker: true, lowLatencyMode: false });
      hlsPlayer.loadSource(proxyUrl);
      hlsPlayer.attachMedia(video);
      hlsPlayer.on(window.Hls.Events.MANIFEST_PARSED, () => {
        video.play().catch(() => {});
      });
      hlsPlayer.on(window.Hls.Events.ERROR, (_event, data) => {
        if (!data || !data.fatal) return;
        setPlayerMessage(
          message,
          "HLS 播放失败，可能是源站限制或线路失效。可以换一条线路，或复制地址用 VLC / PotPlayer 播放。"
        );
      });
      setPlayerMessage(message, playDataElement?.dataset.proxyEnabled === "0" ? "正在直连源站加载 HLS；如被跨域限制，可复制地址到外部播放器。" : "正在通过云端代理加载 HLS 线路…");
      return;
    }
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = proxyUrl;
      video.play().catch(() => {});
      setPlayerMessage(message, "使用浏览器原生 HLS + 本地代理播放。");
      return;
    }
    setPlayerMessage(
      message,
      "当前浏览器不支持 HLS。请复制线路地址，用 VLC / PotPlayer 播放。"
    );
    return;
  }

  video.src = url;
  video.play().catch(() => {});
  setPlayerMessage(message, "已载入线路；如果无法播放，请复制地址用外部播放器打开。");
}

function setPlayerMessage(element, text) {
  if (element) element.textContent = text || "";
}

function resetPlayer() {
  if (hlsPlayer) {
    try {
      hlsPlayer.destroy();
    } catch (err) {
      /* ignore */
    }
    hlsPlayer = null;
  }
  const video = document.getElementById("play-video");
  if (video) {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
}


let toastTimer;
function updateChannelLogo(image) {
  if (!(image instanceof HTMLImageElement) || !image.hasAttribute("data-channel-logo")) return;
  const loaded = image.complete && image.naturalWidth > 0;
  image.closest(".channel-logo")?.classList.toggle("logo-ready", loaded);
  if (image.complete && !loaded) image.hidden = true;
}
document.addEventListener("load", event => updateChannelLogo(event.target), true);
document.addEventListener("error", event => updateChannelLogo(event.target), true);
document.querySelectorAll("img[data-channel-logo]").forEach(updateChannelLogo);

function showToast(message) {
  const toast = document.getElementById("toast");
  if (!toast) return;
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3000);
}

function setNavigation(open, moveFocus = true) {
  document.body.classList.toggle("nav-open", open);
  const backdrop = document.querySelector("[data-nav-close]");
  const toggle = document.querySelector("[data-nav-toggle]");
  const sidebar = document.querySelector(".sidebar");
  const mobile = window.matchMedia("(max-width: 900px)").matches;
  if (sidebar) sidebar.inert = mobile && !open;
  if (backdrop) backdrop.hidden = !open;
  if (toggle) {
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
  }
  if (moveFocus && open) document.querySelector('.sidebar a[aria-current="page"]')?.focus();
  else if (moveFocus && toggle && mobile) toggle.focus();
}
document.addEventListener("click", (event) => {
  if (event.target.closest("[data-search-focus]")) document.querySelector('.global-search input')?.focus();
  if (event.target.closest("[data-nav-toggle]")) setNavigation(!document.body.classList.contains("nav-open"));
  if (event.target.closest("[data-nav-close]")) setNavigation(false);
});
window.matchMedia("(max-width: 900px)").addEventListener("change", () => setNavigation(false, false));
setNavigation(false, false);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.body.classList.contains("nav-open")) setNavigation(false);
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.closest("input, textarea, select, [contenteditable]")) {
    const search = document.querySelector('.global-search input');
    if (search) { event.preventDefault(); search.focus(); }
  }
  if (event.key !== "Tab") return;
  const scope = document.querySelector('.modal:not([hidden]) .modal-box') ||
    (document.body.classList.contains("nav-open") ? document.querySelector(".sidebar") : null);
  if (!scope) return;
  const items = Array.from(scope.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]')).filter(el => !el.hidden && el.getClientRects().length);
  if (!items.length) return;
  if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1).focus(); }
  else if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0].focus(); }
});

// Keep wide tables scrollable without widening the whole page.
document.querySelectorAll("table").forEach(table => {
  if (table.parentElement.classList.contains("table-scroll")) return;
  const wrapper = document.createElement("div");
  wrapper.className = "table-scroll";
  table.before(wrapper);
  wrapper.append(table);
});

document.getElementById("play-search")?.addEventListener("input", (event) => {
  const query = event.target.value.trim().toLowerCase();
  let visible = 0;
  document.querySelectorAll(".play-channel").forEach(button => {
    button.hidden = !button.dataset.search.toLowerCase().includes(query);
    if (!button.hidden) visible++;
  });
  const empty = document.getElementById("play-search-empty");
  if (empty) empty.hidden = visible > 0;
});

// Show the relevant source input while retaining saved values.
document.querySelectorAll('select[name="origin"]').forEach(select => {
  function update() {
    const fields = { playlist_file: "upload", url: "url", inline_text: "inline" };
    Object.entries(fields).forEach(([name, origin]) => {
      const field = select.form.querySelector(`[name="${name}"]`);
      const label = field?.closest("label");
      if (label) label.hidden = select.value !== origin;
    });
  }
  select.addEventListener("change", update);
  update();
});
