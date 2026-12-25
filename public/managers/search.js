

export default class SearchManager {
  constructor(fetchWithPin, selectNotepad, windows) {
    this.fetchWithPin = fetchWithPin;
    this.selectNotepad = selectNotepad;
    this.windows = windows; // show(window, field) and hide(window), as for every other window
    this.found = null; // the answer on screen
    this.turn = 0;     // counts searches, so the answer to an older one is never shown
    this.query = "";
    this.selectedIndex = -1;
    this.searchModal = document.getElementById("search-modal");
    this.searchBox = document.getElementById("search-box");
    this.searchResults = document.getElementById("search-results");
    this.resultItems = this.searchResults.querySelectorAll("li");
    this.openSearchBtn = document.getElementById("search-open");
  }

  debounce(func, delay = 300) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => func(...args), delay);
    }
  }

  async search(newQuery) {
    this.clearResults();
    this.query = newQuery;
    const turn = this.turn;
    const response = await this.fetchWithPin(`/api/search?query=${encodeURIComponent(newQuery)}&page=1`);
    const found = await response.json();
    if (turn === this.turn) this.displayResults(this.found = found);
  }

  // The text as page nodes, with what was searched for marked. Pad names and words are text, never page code.
  highlightMatch(text) {
    const query = this.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return text.split(new RegExp(`(${query})`, "gi")).map((part, i) =>
      i % 2 ? Object.assign(document.createElement("mark"), { textContent: part }) : part);
  }

  handleKeydown(e) {
    if (!this.searchModal.classList.contains("visible")) return; // Prevent running when modal is closed
    if (this.resultItems.length === 0) return;

    if (e.key ==="ArrowDown") this.selectedIndex = Math.min(this.selectedIndex + 1, this.resultItems.length - 1);
    else if (e.key === "ArrowUp") this.selectedIndex = Math.max(this.selectedIndex - 1, 0);
    else if (e.key === "Enter") {
      e.preventDefault(); // The window closes at once, and this key must not press the button that gets the focus back
      this.openNotepad(this.resultItems[Math.max(this.selectedIndex, 0)].dataset.id); // opens the first item by default
      return;
    }

    this.displayResults(this.found);
  }

  displayResults(data) {
    const results = data.results;
    if(!results || results?.length === 0) {
      return;
    }

    this.searchResults.replaceChildren(...results.map((result, i) => {
      const item = document.createElement("li"), name = document.createElement("strong");
      if (i === this.selectedIndex) item.classList.add("selected");
      item.dataset.id = result.id;
      name.append(...this.highlightMatch(result.name));
      item.append(name, ` [${result.match}]`);
      return item;
    }));

    // Update resultItems after the DOM has been updated
    this.resultItems = this.searchResults.querySelectorAll("li");
    this.resultItems.forEach(item => {
      item.addEventListener("click", async () => {
          const id = item.getAttribute("data-id");
          await this.openNotepad(id);
        });
    });
  }
  
  clearResults() {
    this.turn++; // an answer still on its way is no longer wanted
    this.searchResults.replaceChildren();
    this.selectedIndex = -1;
    this.resultItems = this.searchResults.querySelectorAll("li");
  }

  async openNotepad(id) {
    this.closeModal(); // First: the pad then takes the focus
    await this.selectNotepad(id);
  }

  openModal() {
    this.windows.show(this.searchModal, this.searchBox);
    this.clearResults();
    this.openSearchBtn.classList.add('active');
  }

  closeModal() {
    this.windows.hide(this.searchModal);
  }

  // The window was closed, here or by another one that opened
  closed() {
    this.openSearchBtn.classList.remove('active');
    this.searchBox.value = "";
    this.clearResults();
  }

  addEventListeners() {
    this.openSearchBtn.addEventListener("click", this.openModal.bind(this));
    const searchSoon = this.debounce((e) => {
      if (!e.target.value) {
        this.clearResults();
        return;
      }

      this.search(e.target.value);
    });
    this.searchBox.addEventListener("input", (e) => {
      this.turn++; // the answer to what stood here before is no longer wanted
      searchSoon(e);
    });
    
    document.addEventListener("keydown", (e) => this.handleKeydown(e));

    this.searchModal.addEventListener("click", (e) => {
      if (e.target.id === "search-modal") this.closeModal();
    })
  }
}