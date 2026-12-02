const loginPanel = document.querySelector("#login-panel");
const loginForm = document.querySelector("#login-form");
const loginError = document.querySelector("#login-error");
const setupHelp = document.querySelector("#setup-help");
const appShell = document.querySelector("#app-shell");
const userTools = document.querySelector("#user-tools");
const userName = document.querySelector("#user-name");
const goalFormPanel = document.querySelector("#goal-form-panel");
const goalForm = document.querySelector("#goal-form");
const goalError = document.querySelector("#goal-error");
const pageError = document.querySelector("#page-error");
const goalGrid = document.querySelector("#goal-grid");
const checklistEditList = document.querySelector("#checklist-edit-list");
const photoManager = document.querySelector("#photo-manager");

const STATUS_LABELS = {
  todo: "To Do",
  in_progress: "In Progress",
  completed: "Completed"
};
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const MAX_PHOTOS = 10;

let user = null;
let members = [];
let goals = [];
let editingGoalId = null;

function makeElement(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text) {
    node.textContent = text;
  }
  return node;
}

function makeButton(label, className, handler) {
  const button = makeElement("button", className, label);
  button.type = "button";
  button.addEventListener("click", handler);
  return button;
}

async function request(path, options = {}) {
  const bodyIsBlob = options.body instanceof Blob;
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body && !bodyIsBlob ? { "Content-Type": "application/json" } : {}),
      ...(bodyIsBlob ? { "Content-Type": options.body.type } : {}),
      ...options.headers
    }
  });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json()
    : null;
  if (!response.ok) {
    const error = new Error(body?.error ?? `Request failed (${response.status}).`);
    error.status = response.status;
    if (response.status === 401 && user && path !== "/api/login") {
      showLogin(false);
      loginError.textContent = "Your session expired. Please sign in again.";
    }
    throw error;
  }
  return body;
}

function localDateValue() {
  const date = new Date();
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 10);
}

function formatDate(value) {
  if (!value) {
    return "";
  }
  const date = new Date(`${value}T12:00:00Z`);
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(date);
}

function showLogin(showSetup) {
  user = null;
  members = [];
  goals = [];
  editingGoalId = null;
  appShell.hidden = true;
  userTools.hidden = true;
  userName.textContent = "";
  loginPanel.hidden = false;
  setupHelp.hidden = !showSetup;
  loginError.textContent = "";
  goalGrid.replaceChildren();
}

function ownerLabel(ownerId) {
  if (ownerId === "shared") {
    return "Shared";
  }
  return members.find((member) => member.id === ownerId)?.username ?? "Household member";
}

function renderOwnerChoices(selectedId = user?.id ?? "") {
  const ownerSelect = document.querySelector("#goal-owner");
  ownerSelect.replaceChildren();
  for (const member of members) {
    const option = makeElement("option", "", member.username);
    option.value = member.id;
    ownerSelect.append(option);
  }
  const shared = makeElement("option", "", "Shared");
  shared.value = "shared";
  ownerSelect.append(shared);
  if (selectedId) {
    ownerSelect.value = selectedId;
  }
}

function renderFilters() {
  const categoryFilter = document.querySelector("#filter-category");
  const selectedCategory = categoryFilter.value;
  const categories = [...new Set(goals.map((goal) => goal.category))]
    .sort((left, right) => left.localeCompare(right));
  categoryFilter.replaceChildren(makeElement("option", "", "All categories"));
  categoryFilter.firstElementChild.value = "all";
  for (const category of categories) {
    const option = makeElement("option", "", category);
    option.value = category;
    categoryFilter.append(option);
  }
  categoryFilter.value = categories.some((category) => category.toLowerCase() === selectedCategory.toLowerCase())
    ? selectedCategory : "all";

  const ownerFilter = document.querySelector("#filter-owner");
  const selectedOwner = ownerFilter.value;
  ownerFilter.replaceChildren();
  const allOption = makeElement("option", "", "Everyone");
  allOption.value = "all";
  ownerFilter.append(allOption);
  const sharedOption = makeElement("option", "", "Shared");
  sharedOption.value = "shared";
  ownerFilter.append(sharedOption);
  for (const member of members) {
    const option = makeElement("option", "", member.username);
    option.value = member.id;
    ownerFilter.append(option);
  }
  ownerFilter.value = [...ownerFilter.options].some((option) => option.value === selectedOwner)
    ? selectedOwner : "all";

  const suggestions = document.querySelector("#category-suggestions");
  suggestions.replaceChildren(...categories.map((category) => {
    const option = makeElement("option");
    option.value = category;
    return option;
  }));
}

function goalPayload(goal) {
  return {
    title: goal.title,
    description: goal.description,
    category: goal.category,
    status: goal.status,
    ownerId: goal.ownerId,
    targetDate: goal.targetDate,
    completedDate: goal.completedDate,
    tags: [...goal.tags],
    checklist: goal.checklist.map((item) => ({
      text: item.text,
      completed: item.completed
    }))
  };
}

function filteredGoals() {
  const status = document.querySelector("#filter-status").value;
  const category = document.querySelector("#filter-category").value;
  const owner = document.querySelector("#filter-owner").value;
  return goals.filter((goal) =>
    (status === "all" || goal.status === status) &&
    (category === "all" || goal.category.toLowerCase() === category.toLowerCase()) &&
    (owner === "all" || goal.ownerId === owner)
  );
}

async function toggleChecklist(goal, itemIndex, checked) {
  const payload = goalPayload(goal);
  payload.checklist[itemIndex].completed = checked;
  try {
    await request(`/api/goals/${encodeURIComponent(goal.id)}`, {
      method: "PUT",
      body: JSON.stringify(payload)
    });
    await loadData();
  } catch (error) {
    pageError.textContent = error.message;
    renderGoals();
  }
}

function makeGoalCard(goal) {
  const card = makeElement("article", "goal-card");
  const content = makeElement("div", "goal-card-content");
  const header = makeElement("div", "card-heading");
  const titleBlock = makeElement("div", "goal-title-block");
  titleBlock.append(makeElement("h2", "", goal.title));
  const status = makeElement("span", `status-pill status-${goal.status}`, STATUS_LABELS[goal.status]);
  header.append(titleBlock, status);

  const meta = makeElement("p", "goal-meta");
  meta.append(
    makeElement("span", "", goal.category),
    makeElement("span", "", `Owner: ${goal.ownerName}`),
    makeElement("span", "", `Added by ${goal.creatorUsername}`)
  );
  if (goal.targetDate) {
    meta.append(makeElement("span", "", `Target ${formatDate(goal.targetDate)}`));
  }
  if (goal.completedDate) {
    meta.append(makeElement("span", "", `Completed ${formatDate(goal.completedDate)}`));
  }
  content.append(header, meta);

  if (goal.description) {
    content.append(makeElement("p", "goal-description", goal.description));
  }
  if (goal.tags.length > 0) {
    const tags = makeElement("div", "tag-list");
    for (const tag of goal.tags) {
      tags.append(makeElement("span", "tag-chip", tag));
    }
    content.append(tags);
  }
  if (goal.checklist.length > 0) {
    const list = makeElement("ul", "goal-checklist");
    for (const [index, item] of goal.checklist.entries()) {
      const li = makeElement("li");
      const label = makeElement("label");
      const checkbox = makeElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = item.completed;
      checkbox.setAttribute("aria-label", `Mark checklist step complete: ${item.text}`);
      checkbox.addEventListener("change", () => toggleChecklist(goal, index, checkbox.checked));
      label.append(checkbox, makeElement("span", "", item.text));
      li.append(label);
      list.append(li);
    }
    const completeCount = goal.checklist.filter((item) => item.completed).length;
    content.append(
      makeElement("p", "checklist-progress", `${completeCount} of ${goal.checklist.length} steps complete`),
      list
    );
  }
  if (goal.photos.length > 0) {
    const photos = makeElement("div", "goal-photos");
    for (const photo of goal.photos) {
      const link = makeElement("a");
      link.href = `/api/photos/${encodeURIComponent(photo.id)}`;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.setAttribute("aria-label", `Open photo memory for ${goal.title}`);
      const image = makeElement("img");
      image.src = link.href;
      image.alt = `Photo memory for ${goal.title}`;
      image.loading = "lazy";
      link.append(image);
      photos.append(link);
    }
    content.append(photos);
  }

  const actions = makeElement("div", "card-actions");
  actions.append(
    makeButton("Edit", "text-button", () => openEditForm(goal)),
    makeButton("Delete", "text-button text-button-danger", async () => {
      if (!window.confirm(`Delete "${goal.title}" and its checklist and photos? This cannot be undone.`)) {
        return;
      }
      try {
        await request(`/api/goals/${encodeURIComponent(goal.id)}`, { method: "DELETE" });
        await loadData();
      } catch (error) {
        pageError.textContent = error.message;
      }
    })
  );
  content.append(actions);
  card.append(content);
  return card;
}

function renderGoals() {
  const visibleGoals = filteredGoals();
  goalGrid.replaceChildren(...visibleGoals.map(makeGoalCard));
  document.querySelector("#goal-count").textContent =
    `${visibleGoals.length} ${visibleGoals.length === 1 ? "goal" : "goals"}`;
  const noGoals = goals.length === 0;
  document.querySelector("#empty-state").hidden = visibleGoals.length !== 0;
  document.querySelector("#empty-title").textContent = noGoals
    ? "Something wonderful is waiting." : "No goals match these filters.";
  document.querySelector("#empty-copy").textContent = noGoals
    ? "Add the first goal and start making plans together."
    : "Try another status, category, or owner.";
}

async function loadData() {
  const [memberResponse, goalResponse] = await Promise.all([
    request("/api/members"),
    request("/api/goals")
  ]);
  members = memberResponse.members;
  goals = goalResponse.goals;
  renderOwnerChoices(document.querySelector("#goal-owner").value || user?.id);
  renderFilters();
  renderGoals();
}

function makeChecklistEditRow(item = { text: "", completed: false }) {
  const row = makeElement("div", "checklist-edit-row");
  const checkbox = makeElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = item.completed;
  checkbox.setAttribute("aria-label", "Checklist step complete");
  const input = makeElement("input");
  input.type = "text";
  input.maxLength = 200;
  input.required = true;
  input.placeholder = "A smaller step";
  input.value = item.text;
  input.setAttribute("aria-label", "Checklist step");
  row.append(
    checkbox,
    input,
    makeButton("×", "remove-step", () => row.remove())
  );
  row.lastElementChild.setAttribute("aria-label", "Remove checklist step");
  return row;
}

function collectChecklist() {
  return [...checklistEditList.querySelectorAll(".checklist-edit-row")].map((row) => ({
    text: row.querySelector('input[type="text"]').value.trim(),
    completed: row.querySelector('input[type="checkbox"]').checked
  }));
}

function renderPhotoManager(photos) {
  photoManager.replaceChildren();
  photoManager.hidden = false;
  if (photos.length === 0) {
    photoManager.append(makeElement("p", "form-hint", "No photo memories attached yet."));
    return;
  }
  for (const photo of photos) {
    const item = makeElement("div", "photo-manager-item");
    const image = makeElement("img");
    image.src = `/api/photos/${encodeURIComponent(photo.id)}`;
    image.alt = "Attached photo memory";
    image.loading = "lazy";
    const remove = makeButton("×", "", async () => {
      try {
        await request(`/api/photos/${encodeURIComponent(photo.id)}`, { method: "DELETE" });
        await loadData();
        const goal = goals.find((entry) => entry.id === editingGoalId);
        if (goal) {
          renderPhotoManager(goal.photos);
        }
      } catch (error) {
        goalError.textContent = error.message;
      }
    });
    remove.setAttribute("aria-label", "Delete photo memory");
    item.append(image, remove);
    photoManager.append(item);
  }
}

function resetForm() {
  editingGoalId = null;
  goalForm.reset();
  document.querySelector("#form-heading").textContent = "Add a bucket-list goal";
  document.querySelector("#form-eyebrow").textContent = "A new idea";
  document.querySelector("#save-goal").textContent = "Save goal";
  document.querySelector("#goal-completed-date").value = "";
  document.querySelector("#completed-date-label").hidden = true;
  renderOwnerChoices(user?.id ?? "");
  checklistEditList.replaceChildren();
  photoManager.replaceChildren();
  photoManager.hidden = true;
  document.querySelector("#goal-photos").value = "";
  goalError.textContent = "";
}

function openNewForm() {
  resetForm();
  goalFormPanel.hidden = false;
  document.querySelector("#goal-title").focus();
  goalFormPanel.scrollIntoView({ behavior: "smooth", block: "start" });
}

function openEditForm(goal) {
  resetForm();
  editingGoalId = goal.id;
  document.querySelector("#form-heading").textContent = "Edit bucket-list goal";
  document.querySelector("#form-eyebrow").textContent = "Keep the plan up to date";
  document.querySelector("#save-goal").textContent = "Save changes";
  document.querySelector("#goal-title").value = goal.title;
  document.querySelector("#goal-category").value = goal.category;
  document.querySelector("#goal-owner").value = goal.ownerId;
  document.querySelector("#goal-status").value = goal.status;
  document.querySelector("#goal-target-date").value = goal.targetDate ?? "";
  document.querySelector("#goal-completed-date").value = goal.completedDate ?? "";
  document.querySelector("#goal-description").value = goal.description;
  document.querySelector("#goal-tags").value = goal.tags.join(", ");
  document.querySelector("#completed-date-label").hidden = goal.status !== "completed";
  checklistEditList.replaceChildren(...goal.checklist.map(makeChecklistEditRow));
  renderPhotoManager(goal.photos);
  goalFormPanel.hidden = false;
  document.querySelector("#goal-title").focus();
  goalFormPanel.scrollIntoView({ behavior: "smooth", block: "start" });
}

function currentPayload() {
  return {
    title: document.querySelector("#goal-title").value,
    description: document.querySelector("#goal-description").value,
    category: document.querySelector("#goal-category").value,
    ownerId: document.querySelector("#goal-owner").value,
    status: document.querySelector("#goal-status").value,
    targetDate: document.querySelector("#goal-target-date").value || null,
    completedDate: document.querySelector("#goal-status").value === "completed"
      ? document.querySelector("#goal-completed-date").value || null : null,
    tags: document.querySelector("#goal-tags").value.split(",").map((tag) => tag.trim()).filter(Boolean),
    checklist: collectChecklist()
  };
}

async function uploadSelectedPhotos(goalId, files) {
  if (files.length > MAX_PHOTOS) {
    throw new Error(`Choose no more than ${MAX_PHOTOS} photos at a time.`);
  }
  for (const file of files) {
    if (file.size < 1 || file.size > MAX_PHOTO_BYTES) {
      throw new Error(`${file.name} must be no larger than 4 MB.`);
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      throw new Error(`${file.name} must be a JPEG, PNG, or WebP image.`);
    }
    await request(`/api/goals/${encodeURIComponent(goalId)}/photos`, {
      method: "POST",
      body: file
    });
  }
}

async function saveGoal(event) {
  event.preventDefault();
  goalError.textContent = "";
  const payload = currentPayload();
  const files = [...document.querySelector("#goal-photos").files];
  const wasEditing = Boolean(editingGoalId);
  try {
    const result = await request(
      wasEditing ? `/api/goals/${encodeURIComponent(editingGoalId)}` : "/api/goals",
      { method: wasEditing ? "PUT" : "POST", body: JSON.stringify(payload) }
    );
    const goalId = result.goal.id;
    try {
      await uploadSelectedPhotos(goalId, files);
    } catch (error) {
      editingGoalId = goalId;
      await loadData();
      const savedGoal = goals.find((goal) => goal.id === goalId);
      if (savedGoal) {
        openEditForm(savedGoal);
      }
      goalError.textContent = `Goal saved, but a photo could not be uploaded: ${error.message}`;
      return;
    }
    await loadData();
    resetForm();
    goalFormPanel.hidden = true;
    document.querySelector("#page-status").textContent = "Goal saved.";
  } catch (error) {
    goalError.textContent = error.message;
  }
}

async function loadCurrentUser() {
  const setup = await request("/api/setup");
  try {
    const response = await request("/api/me");
    user = response.user;
    loginPanel.hidden = true;
    appShell.hidden = false;
    userTools.hidden = false;
    userName.textContent = user.username;
    await loadData();
  } catch (error) {
    if (error.status === 401) {
      showLogin(setup.accountSetupRequired);
      return;
    }
    throw error;
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.textContent = "";
  const formData = new FormData(loginForm);
  try {
    await request("/api/login", {
      method: "POST",
      body: JSON.stringify({
        username: formData.get("username"),
        password: formData.get("password")
      })
    });
    await loadCurrentUser();
  } catch (error) {
    loginError.textContent = error.message;
  }
});

document.querySelector("#logout").addEventListener("click", async () => {
  try {
    await request("/api/logout", { method: "POST" });
    showLogin(false);
  } catch (error) {
    pageError.textContent = error.message;
  }
});

document.querySelector("#new-goal").addEventListener("click", openNewForm);
document.querySelector("#close-form").addEventListener("click", () => {
  resetForm();
  goalFormPanel.hidden = true;
});
document.querySelector("#cancel-form").addEventListener("click", () => {
  resetForm();
  goalFormPanel.hidden = true;
});
document.querySelector("#add-checklist-item").addEventListener("click", () => {
  const row = makeChecklistEditRow();
  checklistEditList.append(row);
  row.querySelector('input[type="text"]').focus();
});
document.querySelector("#goal-status").addEventListener("change", (event) => {
  const completed = event.currentTarget.value === "completed";
  document.querySelector("#completed-date-label").hidden = !completed;
  const completedInput = document.querySelector("#goal-completed-date");
  if (completed && !completedInput.value) {
    completedInput.value = localDateValue();
  } else if (!completed) {
    completedInput.value = "";
  }
});
goalForm.addEventListener("submit", saveGoal);

for (const selector of ["#filter-status", "#filter-category", "#filter-owner"]) {
  document.querySelector(selector).addEventListener("change", renderGoals);
}

loadCurrentUser().catch((error) => {
  pageError.textContent = error.message;
});
