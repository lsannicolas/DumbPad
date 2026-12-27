import { OperationsManager, OperationType } from './managers/operations.js';
import { CollaborationManager } from './managers/collaboration.js';
import { CursorManager } from './managers/cursor-manager.js';
import { ToastManager } from './managers/toaster.js';
import SearchManager from './managers/search.js';
import StorageManager from './managers/storage.js';
import SettingsManager from './managers/settings.js'
import ConfirmationManager from './managers/confirmation.js';
import { AskManager } from './managers/ask.js';
import { PadSaver, newPadId } from './managers/pad-saver.js';

document.addEventListener('DOMContentLoaded', async () => {
    const DEBUG = false;
    const THEME_KEY = 'dumbpad_theme';
    let appSettings = {};
    const editorContainer = document.getElementById('editor-container');
    const editor = document.getElementById('editor');
    const padStatus = document.getElementById('pad-status');
    const previewContainer = document.getElementById('preview-container');
    const previewPane = document.getElementById('preview-pane');
    const themeToggle = document.getElementById('theme-toggle');
    const sunIcon = document.getElementById('sun-icon');
    const moonIcon = document.getElementById('moon-icon');
    const toaster = new ToastManager(document.getElementById('toast-container'));
    const copyLinkBtn = document.getElementById('copy-link');
    const notepadSelector = document.getElementById('notepad-selector');
    const newNotepadBtn = document.getElementById('new-notepad');
    const renameNotepadBtn = document.getElementById('rename-notepad');
    const downloadNotepadBtn = document.getElementById('download-notepad');
    const printNotepadBtn = document.getElementById('print-notepad');
    const previewMarkdownBtn = document.getElementById('preview-markdown');
    const deleteNotepadBtn = document.getElementById('delete-notepad');
    const renameModal = document.getElementById('rename-modal');
    const deleteModal = document.getElementById('delete-modal');
    const renameInput = document.getElementById('rename-input');
    const renameCancel = document.getElementById('rename-cancel');
    const renameConfirm = document.getElementById('rename-confirm');
    const deleteCancel = document.getElementById('delete-cancel');
    const deleteConfirm = document.getElementById('delete-confirm');
    const tooltips = document.querySelectorAll('[data-tooltip]');
    const downloadModal = document.getElementById('download-modal');
    const downloadTxt = document.getElementById('download-txt');
    const downloadMd = document.getElementById('download-md');
    const downloadCancel = document.getElementById('download-cancel');
    const settingsButton = document.getElementById('settings-button');
    const settingsModal = document.getElementById('settings-modal');
    const settingsCancel = document.getElementById('settings-cancel');
    const settingsSave = document.getElementById('settings-save');
    const settingsReset = document.getElementById('settings-reset');
    const saveStatus = document.getElementById('save-status');
    const settingsEnableRemoteConnectionMessages = document.getElementById('settings-remote-connection-messages');

    let currentNotepadId = null; // The pad whose text is in the editor; null while there is none, and the editor is locked
    let currentNotepadName = '';
    let selectTurn = 0; // Counts pad changes, so a slow pad that was asked for earlier does not come up late
    let refreshTurn = 0;
    let previousEditorValue = editor.value;
    let currentNotepads = []; // Global array to hold current notepads list
    let dialogPad = null; // { id, name } of the pad the rename or delete box was opened for

    // Initialize managers
    const operationsManager = new OperationsManager();
    operationsManager.DEBUG = DEBUG;
    const cursorManager = new CursorManager({ editor });
    cursorManager.DEBUG = DEBUG;
    const storageManager = new StorageManager();
    let currentTheme =  storageManager.load(THEME_KEY);
    const settingsManager = new SettingsManager(storageManager, applySettings);
    const confirmationManager = new ConfirmationManager();
    const searchManager = new SearchManager(async (url) => {
        // The words just typed first, or the search would not know them. Twice: more may be typed during the first save.
        const id = currentNotepadId;
        for (let i = 0; i < 2 && ['pending', 'saving'].includes(padSaver.state(id)); i++) {
            padSaver.flush(id);
            await padSaver.settled(id);
        }
        return fetchWithPin(url);
    }, selectNotepad, { show: showModal, hide: hideModal });
    
    // The Markdown preview, with its reader and styles: loaded when it is first wanted, for only then is it needed.
    let previewManager = null, previewComing = null;
    const loadPreview = () => previewComing ??= (async () => {
        const [{ PreviewManager }, { marked }] = await Promise.all([import('./managers/preview.js'), import('/js/marked/marked.esm.js'), loadPreviewStyles()]);
        const manager = new PreviewManager({ editor, editorContainer, previewContainer, previewPane, previewMarkdownBtn, toaster, collaborationManager, marked });
        manager.DEBUG = DEBUG;
        await manager.initializeMarkdown(currentTheme);
        manager.addEventListeners();
        return previewManager = manager;
    })().catch((err) => {
        previewComing = null; // The next time tries again
        throw err;
    });

    function loadPreviewStyles() {
        return new Promise((resolve, reject) => {
            const kit = document.querySelector('link[href="Assets/kit.css"]'); // Its rules go over the preview's
            kit.before(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'Assets/preview-styles.css', onload: resolve,
                onerror() { this.remove(); reject(new Error('No styles for the preview')); } }));
        });
    }

    async function showPreview(...how) {
        try {
            await (await loadPreview()).toggleMarkdownPreview(...how);
        } catch (err) {
            console.error('Error loading the preview:', err);
            toaster.show('Could not open the preview. Check your connection.', 'error', false, 4000);
        }
    }

    // Generate user ID and color
    const userId = Math.random().toString(36).substring(2, 15);
    window.userId = userId; // Store userId globally for debugging
    const userColor = getRandomColor(userId);

    let collaborationManager = null;
    
    // Initialize the collaboration manager
    collaborationManager = new CollaborationManager({
        userId,
        userColor,
        currentNotepadId,
        operationsManager,
        editor,
        onNotepadChange: refreshList,
        onPadSaved: (id) => { if (id === currentNotepadId) refreshPad(); },
        onPadDeleted: (id) => { if (id === currentNotepadId) currentPadGone(); else refreshList(); },
        onRemoteText: () => {
            padSaver.heard(currentNotepadId, editor.value);
            textReplaced();
        },
        hasUnsent: () => padSaver.has(currentNotepadId),
        onUserDisconnect: (disconnectedUserId) => cursorManager.handleUserDisconnection(disconnectedUserId),
        onCursorUpdate: (remoteUserId, position, color) => cursorManager.updateCursorPosition(remoteUserId, position, color),
        settingsManager,
        toaster
    });
    collaborationManager.DEBUG = DEBUG;
    collaborationManager.setupWebSocket(); // Initialize WebSocket connection immediately

    // Saving (managers/pad-saver.js): each pad's words, whichever pad is on screen.
    let padStorage = null;
    try { padStorage = window.localStorage; } catch { /* blocked: drafts then last as long as the page */ }
    const padSaver = new PadSaver({
        ask,
        storage: padStorage,
        page: userId,
        on: {
            state: showSaveState,
            text: (id, text) => { if (id === currentNotepadId) setEditorText(text); },
            busy: (id) => id === currentNotepadId && collaborationManager.isReceivingUpdate,
            failed: ({ id, name }, tooLong) => {
                const here = id === currentNotepadId;
                const message = tooLong ? `${here ? 'This pad' : `"${name}"`} is too long to save. Move part of it to another pad.`
                    : here ? 'Not saved: check your connection' : `"${name}" is not saved yet. It is kept here and sent when the connection is back.`;
                toaster.show(message, 'error', false, here && !tooLong ? 4000 : 8000);
            },
            full: () => toaster.show('There is no room here to keep unsent words. Leave this page open until they are saved.', 'error', false, 8000),
            joined: ({ name }) => toaster.show(`"${name}" was also changed on another device. Both changes are kept.`, 'success', false, 6000),
            gone: ({ name }) => askToKeep(name),
            left: (id) => { if (id === currentNotepadId) openAnotherPad(); },
            moved: async (from, pad, { why, was }) => {
                const here = from === currentNotepadId;
                if (here) {
                    // The same words stay in the editor; from here on they are the new pad's.
                    currentNotepadId = collaborationManager.currentNotepadId = pad.id;
                    currentNotepadName = pad.name;
                    saveUndoStack(undoStack);
                    saveRedoStack(redoStack);
                    updateUrlWithNotepad(pad.name);
                    padChanged();
                }
                toaster.show(why === 'gone' ? `Your words are now in "${pad.name}".`
                    : `${here ? 'This pad' : `"${was}"`} was also changed on another device. Your version is now in "${pad.name}".`, 'success', false, 8000);
                if (why === 'gone') collaborationManager.tellDeleteReverted(from, was);
                else for (const news of [{ type: 'notepad_change' }, { type: 'update', notepadId: from }]) collaborationManager.tell(news);
                await refreshList();
            },
        },
    });

    // Ask (managers/ask.js). Its text goes in through the editor's own input path, so collaborators, undo and
    // autosave see it like typing.
    const askManager = new AskManager({
        fetchWithPin,
        getNote: () => ({
            id: currentNotepadId,
            content: editor.value,
            name: currentNotepads.find((n) => n.id === currentNotepadId)?.name || 'Untitled',
        }),
        addToNote: (text) => { needPad(); appendToEditor(text); },
        setNote: (text) => { needPad(); replaceEditor(text); },
    });
    function needPad() {
        if (!currentNotepadId) throw new Error('No pad is open, so nothing was written');
    }

    function appendToEditor(text) {
        const current = editor.value;
        const gap = !current.trim() ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
        const insert = gap + text.replace(/\s+$/, '') + '\n';
        editor.focus();
        editor.setSelectionRange(current.length, current.length);
        // execCommand keeps the browser's own undo; the fallback sends the same input event by hand.
        if (!document.execCommand('insertText', false, insert)) {
            editor.setRangeText(insert, current.length, current.length, 'end');
            editor.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: insert }));
        }
        editor.scrollTop = editor.scrollHeight;
    }

    // Replaces the whole note as a delete and an insert, so collaborators and undo see both.
    function replaceEditor(text) {
        editor.focus();
        editor.select();
        if (editor.value && !document.execCommand('delete')) {
            editor.value = '';
            editor.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward' }));
        }
        if (text && !document.execCommand('insertText', false, text)) {
            editor.setRangeText(text, 0, 0, 'end');
            editor.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text }));
        }
        editor.setSelectionRange(0, 0);
        editor.scrollTop = 0;
    }

    // Keep the app inside the part of the screen the phone's keyboard leaves visible, so the line being typed
    // stays above the keyboard instead of under it (iOS does not resize the page for the keyboard).
    const viewport = window.visualViewport;
    if (viewport) {
        let fullWidth = 0, fullHeight = 0;
        const fitViewport = () => {
            document.documentElement.style.setProperty('--vvh', `${viewport.height}px`);
            document.documentElement.style.setProperty('--vvt', `${viewport.offsetTop}px`);
            // A visible area much shorter than the tallest seen at this width means the on-screen keyboard is up
            // (iOS shrinks only the visual viewport; Android with resizes-content shrinks the window too).
            if (viewport.width !== fullWidth) { fullWidth = viewport.width; fullHeight = 0; }
            fullHeight = Math.max(fullHeight, viewport.height);
            document.documentElement.classList.toggle('keyboard-up', viewport.height < fullHeight * 0.8);
        };
        viewport.addEventListener('resize', fitViewport);
        viewport.addEventListener('scroll', fitViewport);
        fitViewport();
    }
    
    // Generate a deterministic color for the user based on their ID
    function getRandomColor(userId) {
        const colors = [
            '#FF6B6B', '#4ECDC4', '#45B7D1', '#96CEB4',
            '#FFEEAD', '#D4A5A5', '#9B59B6', '#3498DB',
            '#E67E22', '#27AE60', '#F1C40F', '#E74C3C'
        ];
        
        // Use a more sophisticated hash function (FNV-1a)
        let hash = 2166136261; // FNV offset basis
        for (let i = 0; i < userId.length; i++) {
            hash ^= userId.charCodeAt(i);
            hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
        }
        
        // Add timestamp component to further reduce collisions
        // but keep it deterministic for the same user
        const timeComponent = parseInt(userId.slice(-4), 36);
        hash = (hash ^ timeComponent) >>> 0; // Convert to unsigned 32-bit
        
        // Use modulo bias reduction technique
        const MAX_INT32 = 0xFFFFFFFF;
        const scaled = (hash / MAX_INT32) * colors.length;
        const index = Math.floor(scaled);
        
        return colors[index];
    }
    
    // Add credentials to all API requests
    async function fetchWithPin(url, options = {}) {
        options.credentials = 'same-origin';
        try {
            return fetch(url, options); 
        } 
        catch (error) {
            console.log(error);
            toaster.show(error, "error", true);
        }
    };

    // One request about pads. Answers { status, data } and never throws; status is 0 when no answer came back.
    async function ask(method, url, body) {
        const text = body && JSON.stringify(body);
        try {
            const response = await fetchWithPin(url, {
                method,
                cache: 'no-store',
                headers: { 'X-Pad-Versions': '1', ...(text && { 'Content-Type': 'application/json' }) }, // This page saves with a base
                ...(text && { body: text }),
                signal: AbortSignal.timeout?.(30000 + Math.round((text?.length || 0) / 20)), // A long pad takes a while on a slow line
            });
            return { status: response.status, data: await response.json().catch(() => null) };
        } catch (err) {
            console.warn(`${method} ${url} got no answer:`, err);
            return { status: 0, data: null };
        }
    }

    // A button whose work takes a moment does nothing more until that is done, nor for the second tap of a double tap.
    function oneAtATime(work, atLeast = 0) {
        let busy = false;
        return async (...args) => {
            if (busy) return undefined;
            busy = true;
            const since = Date.now();
            try { return await work(...args); }
            finally { setTimeout(() => { busy = false; }, Math.max(0, since + atLeast - Date.now())); }
        };
    }

    // Copy current notepad link to clipboard
    async function copyCurrentNotepadLink() {
        if (!currentNotepadId) return;
        const link = new URL(window.location);
        link.searchParams.delete('id');
        link.searchParams.set('pad', currentNotepadId);
        const currentUrl = link.href;
        try {
            await navigator.clipboard.writeText(currentUrl);
            toaster.show('Link copied to clipboard', 'success');
        } catch (err) {
            // Fallback for older browsers
            const textArea = document.createElement('textarea');
            textArea.value = currentUrl;
            document.body.appendChild(textArea);
            textArea.select();
            
            try {
                document.execCommand('copy');
                toaster.show('Link copied to clipboard', 'success');
            } catch (fallbackErr) {
                toaster.show('Failed to copy link', 'error');
            }
            
            document.body.removeChild(textArea);
        }
    };

    // Update URL with notepad name without reloading the page
    function updateUrlWithNotepad(notepadName) {
        if (!notepadName) return;
        
        const url = new URL(window.location);
        url.searchParams.delete('pad');
        url.searchParams.set('id', notepadName);
        if (url.href.length > 2000) url.searchParams.set('id', currentNotepadId); // Too long to open again
        
        // Use pushState to update URL without reloading
        window.history.pushState({ notepadName }, '', url.toString());
    }

    // The pad a link names: by its very name, by its id, or by its name in other capitals. In that order, over all pads.
    function findByLink(pads, wanted) {
        return pads.find(np => np.name === wanted) || pads.find(np => np.id === wanted)
            || pads.find(np => np.name.toLowerCase() === wanted.toLowerCase());
    }

    function padFromUrl(pads, params) {
        const stable = params.get('pad'), legacy = params.get('id');
        return stable ? pads.find(np => np.id === stable) : legacy ? findByLink(pads, legacy) : undefined;
    }

    // Handle query parameter selection on initial page load
    function handleQueryParameterSelection(notepadsList, defaultNotepadId) {
        const urlParams = new URLSearchParams(window.location.search);
        const requestedId = urlParams.get('pad') || urlParams.get('id');
        
        if (requestedId) {
            const foundNotepad = padFromUrl(notepadsList, urlParams);
            
            if (foundNotepad) {
                return foundNotepad.id;
            } else {
                // Notepad not found, show error toast
                toaster.show(`Notepad '${requestedId}' not found`, 'error');
            }
        }
        
        return defaultNotepadId; // Return default if no query param or not found
    }

    // Read the list of pads again. Never changes which pad is open; answers the server's data, or null when it failed.
    async function refreshList(result) {
        const { status, data } = result ?? await ask('GET', '/api/notepads');
        if (status !== 200 || !Array.isArray(data?.notepads_list)) return null;
        showList(data.notepads_list);
        // Gone while this page did not hear of it.
        if (currentNotepadId && !currentNotepads.some(np => np.id === currentNotepadId)) currentPadGone();
        return data;
    }

    function showList(notepadsList) {
        currentNotepads = notepadsList;
        for (const { id, name } of currentNotepads) padSaver.renamed(id, name);
        currentNotepadName = currentNotepads.find(np => np.id === currentNotepadId)?.name ?? currentNotepadName;
        notepadSelector.replaceChildren(...currentNotepads.map(pad => new Option(pad.name, pad.id)));
        if (currentNotepadId) notepadSelector.value = currentNotepadId;
    }

    // Open the first pad, and keep trying: without one there is nowhere for words to go.
    function showPadStatus(message) {
        if (!padStatus) return; // An older copy of the page may still be cached
        padStatus.textContent = message;
        padStatus.hidden = !message;
    }

    function offlineControls(offline) {
        for (const button of [newNotepadBtn, renameNotepadBtn, deleteNotepadBtn, copyLinkBtn]) {
            button.disabled = offline;
            if (offline) button.setAttribute('aria-describedby', 'pad-status');
            else button.removeAttribute('aria-describedby');
        }
    }

    let startTimer, wantedNotepadId, startFailed = false;
    const startPads = oneAtATime(async () => {
        clearTimeout(startTimer);
        if (currentNotepadId) return;
        let turn = selectTurn;
        if (!startFailed) showPadStatus('Loading pads…');
        const result = await ask('GET', '/api/notepads');
        const data = await refreshList(result);
        if (data && turn === selectTurn) {
            wantedNotepadId ??= handleQueryParameterSelection(currentNotepads, data['note_history']);
            const pad = currentNotepads.find(np => np.id === wantedNotepadId) || currentNotepads.at(-1);
            if (pad) {
                notepadSelector.value = pad.id;
                turn++;
                const updateUrl = new URLSearchParams(location.search).get('pad') !== pad.id;
                await selectNotepad(pad.id, { quiet: startFailed, updateUrl });
            }
        }
        if (currentNotepadId) return padSaver.retry();
        startTimer = setTimeout(startPads, 5000);
        if (turn !== selectTurn) return; // Another pad was picked meanwhile, and is on its way
        notepadSelector.selectedIndex = -1; // So that any pad can be picked meanwhile
        if (result.status === 0 || !navigator.onLine) {
            const params = new URLSearchParams(location.search);
            const stable = params.get('pad');
            const draft = padSaver.recovered(stable || params.get('id'), Boolean(stable));
            offlineControls(true);
            if (draft) {
                wantedNotepadId = draft.id; // Keep the visible draft open even if another device changed the history
                currentNotepadName = draft.name;
                notepadSelector.replaceChildren(new Option(draft.name, draft.id));
                notepadSelector.value = draft.id;
                setEditorText(draft.text);
            }
            showPadStatus(draft ? 'Offline. This draft is on this device. Reconnect to edit, sync, or copy a link.' : 'Offline. Reconnect to open your pads.');
        } else {
            showPadStatus('Could not load your pads. Use the cloud button to retry.');
        }
        startFailed = true;
        showSaveState();
    });

    // The pad on screen was deleted or given up: open another one, or none.
    async function openAnotherPad() {
        currentNotepadId = collaborationManager.currentNotepadId = null;
        editor.readOnly = true;
        setEditorText('');
        padChanged();
        wantedNotepadId = '';
        await startPads();
    }

    // The pad on screen was deleted on another device.
    async function currentPadGone() {
        const id = currentNotepadId, name = currentNotepadName;
        if (!id || padSaver.keeping(id)) return;
        if (await askToKeep(name)) {
            await padSaver.keep(id, name, editor.value);
        } else {
            padSaver.forget(id, false);
            await openAnotherPad();
        }
    }
    function askToKeep(name) {
        return confirmationManager.show(`"${name}" has been deleted on another device.\n\nKeep the words you have here in a new pad?`);
    }

    // The pad on screen may have changed elsewhere (this page slept, or another one saved): show the newer text,
    // unless words typed here are still on their way.
    async function refreshPad() {
        const turn = ++refreshTurn;
        const id = currentNotepadId, shown = editor.value;
        if (!id || padSaver.has(id)) return;
        const { status, data } = await ask('GET', `/api/notes/${encodeURIComponent(id)}`);
        if (turn !== refreshTurn || id !== currentNotepadId || padSaver.has(id) || editor.value !== shown || collaborationManager.isReceivingUpdate) return;
        if (status === 404) return currentPadGone();
        if (status !== 200 || typeof data?.content !== 'string') return;
        const text = padSaver.open(id, data);
        if (text !== shown) setEditorText(text);
    }

    // Put text in the editor that was not typed here. The cursor stays at the same words.
    function setEditorText(text) {
        const was = editor.value, { selectionStart, selectionEnd, scrollTop } = editor;
        let same = 0;
        while (same < was.length && was[same] === text[same]) same++;
        const moved = (at) => at <= same ? at : Math.max(same, at + text.length - was.length);
        editor.value = text;
        if (document.activeElement === editor) editor.setSelectionRange(moved(selectionStart), moved(selectionEnd));
        editor.scrollTop = scrollTop;
        textReplaced();
    }

    // The editor now holds text that was not typed here.
    function textReplaced() {
        previousEditorValue = editor.value;
        // The steps to undo are places in the old text.
        if (currentNotepadId) {
            saveUndoStack(undoStack = []);
            saveRedoStack(redoStack = []);
        }
        askManager.noteChanged();
        previewManager?.updatePreviewIfActive(editor.value);
    }

    // The person changed the text: keep the words first, then show the change to the other pages and make it a step to undo.
    function textTyped() {
        debouncedSave(editor.value);
        let text = previousEditorValue;
        const operations = operationsManager.operationsBetween(text, editor.value, userId);
        previousEditorValue = editor.value;
        for (const operation of operations) {
            collaborationManager.sendOperation(operation, text);
            text = operationsManager.applyOperation(operation, text);
            undoStack.push(getInverseOperation(operation));
        }
        if (operations.length) {
            saveUndoStack(undoStack);
            saveRedoStack(redoStack = []);
        }
        previewManager?.updatePreviewIfActive(editor.value);
        collaborationManager.updateLocalCursor();
    }

    // Another pad is on screen, or none: a window that was opened over the one before must not act on this one.
    function padChanged() {
        refreshTurn++;
        dialogPad = null;
        closeAllModals();
        askManager.noteChanged();
    }

    // Helper function to handle tab indentation
    function handleTabIndentation(textarea, start, end, value) {
        if (start === end) {
            // No selection: insert two spaces at cursor position
            textarea.setRangeText('  ', start, end, 'end');
            textarea.setSelectionRange(start + 2, start + 2);
        } else {
            // Selection: indent all selected lines
            const lines = value.split('\n');
            const startLine = value.substring(0, start).split('\n').length - 1;
            const endLine = value.substring(0, end).split('\n').length - 1;
            for (let i = startLine; i <= endLine; i++) {
                lines[i] = '  ' + lines[i];
            }
            replaceLines(textarea, start, end, value, lines.slice(startLine, endLine + 1).join('\n'));
            // Adjust selection
            const addedChars = (endLine - startLine + 1) * 2;
            textarea.setSelectionRange(start + 2, end + addedChars);
        }
        textTyped();
    }

    // Helper function to handle shift+tab (unindent)
    function handleShiftTabIndentation(textarea, start, end, value) {
        if (start === end) {
            // No selection: remove indentation from current line
            const lineStart = value.lastIndexOf('\n', start - 1) + 1;
            if (value.startsWith('  ', lineStart)) {
                textarea.setRangeText('', lineStart, lineStart + 2, 'end');
                // Adjust cursor position
                const newCursorPos = Math.max(lineStart, start - 2);
                textarea.setSelectionRange(newCursorPos, newCursorPos);
            }
        } else {
            // Selection: remove indentation from all selected lines
            const lines = value.split('\n');
            const startLine = value.substring(0, start).split('\n').length - 1;
            const endLine = value.substring(0, end).split('\n').length - 1;
            for (let i = startLine; i <= endLine; i++) {
                if (lines[i].startsWith('  ')) {
                    lines[i] = lines[i].substring(2);
                }
            }
            replaceLines(textarea, start, end, value, lines.slice(startLine, endLine + 1).join('\n'));
            // Adjust selection
            const removedChars = (endLine - startLine + 1) * 2;
            const removedFromStart = lines[startLine].startsWith('  ') ? 2 : 0;
            const newStart = Math.max(0, start - removedFromStart);
            const newEnd = Math.max(newStart, end - removedChars);
            textarea.setSelectionRange(newStart, newEnd);
        }
        textTyped();
    }

    // Puts new text in place of the whole lines that a selection touches
    function replaceLines(textarea, start, end, value, text) {
        const lineEnd = value.indexOf('\n', end);
        textarea.setRangeText(text, value.lastIndexOf('\n', start - 1) + 1, lineEnd === -1 ? value.length : lineEnd, 'end');
    }

    // --- Session-based Undo/Redo per Notepad ---
    // We store undo/redo history in sessionStorage per user AND per notepad.
    // This ensures each client has its own independent undo/redo state for each notepad,
    // which is crucial for collaborative editing across multiple notepads.
    // Undo/redo actions are isolated to the user's session and specific notepad.
    // This prevents accidentally undoing changes from a different notepad.
    // --------------------------------

    // Generate notepad-specific undo/redo stack keys
    function getUndoStackKey(notepadId) {
        return `undoStack_${userId}_${notepadId}`;
    }

    function getRedoStackKey(notepadId) {
        return `redoStack_${userId}_${notepadId}`;
    }

    // Load undo/redo stacks from sessionStorage for specific notepad
    function loadUndoStack(notepadId = currentNotepadId) {
        try {
            const stack = sessionStorage.getItem(getUndoStackKey(notepadId));
            return stack ? JSON.parse(stack) : [];
        } catch (e) {
            return [];
        }
    }

    function loadRedoStack(notepadId = currentNotepadId) {
        try {
            const stack = sessionStorage.getItem(getRedoStackKey(notepadId));
            return stack ? JSON.parse(stack) : [];
        } catch (e) {
            return [];
        }
    }

    function saveUndoStack(stack, notepadId = currentNotepadId) {
        storeStack(getUndoStackKey(notepadId), stack);
    }

    function saveRedoStack(stack, notepadId = currentNotepadId) {
        storeStack(getRedoStackKey(notepadId), stack);
    }

    // Very long pastes can fill the storage. Undo then forgets; typing and saving go on.
    function storeStack(key, stack) {
        try {
            sessionStorage.setItem(key, JSON.stringify(stack));
        } catch (e) {
            sessionStorage.removeItem(key);
        }
    }

    // Initialize stacks per session and notepad
    let undoStack = loadUndoStack();
    let redoStack = loadRedoStack();

    // Helper to get inverse operation
    function getInverseOperation(operation) {
        return { ...operation, type: operation.type === OperationType.INSERT ? OperationType.DELETE : OperationType.INSERT };
    }

    function handleUndo() { step(undoStack, redoStack); }
    function handleRedo() { step(redoStack, undoStack); }

    // Takes the last step of one stack, and puts the way back on the other
    function step(from, to) {
        const operation = from.pop();
        if (!operation) return;
        const text = editor.value;
        editor.value = previousEditorValue = operationsManager.applyOperation(operation, text);
        debouncedSave(editor.value);
        previewManager?.updatePreviewIfActive(editor.value);
        to.push(getInverseOperation(operation));
        saveUndoStack(undoStack);
        saveRedoStack(redoStack);
        collaborationManager.sendOperation(operation, text);
    }

    function addEditorEventListeners() {
        // Track cursor position and selection
        editor.addEventListener('mouseup', () => collaborationManager.updateLocalCursor());
        editor.addEventListener('keyup', () => collaborationManager.updateLocalCursor());
        editor.addEventListener('click', () => collaborationManager.updateLocalCursor());
        editor.addEventListener('scroll', () => cursorManager.updateAllCursors());

        // Escape, and the next Tab leaves the text instead of indenting it. Anything else done in between takes that back.
        let leaving = false;
        for (const type of ['pointerdown', 'input', 'blur']) editor.addEventListener(type, () => { leaving = false; });

        // Handle tab/shift-tab indentation
        editor.addEventListener('keydown', (e) => {
            if (e.key === 'Tab' && leaving) {
                if (e.shiftKey) return; // The browser goes to the button before the text
                e.preventDefault();
                copyLinkBtn.focus(); // The first one of the header; after the text there may be none
                return;
            }
            if (!['Shift', 'Alt'].includes(e.key)) leaving = e.key === 'Escape' && !e.isComposing;
            // Intercept undo/redo
            const isUndo = (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z';
            const isRedo = ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z')));
            if (isUndo) {
                e.preventDefault();
                handleUndo();
                return;
            }
            if (isRedo) {
                e.preventDefault();
                handleRedo();
                return;
            }
            if (e.key === 'Tab') {
                e.preventDefault(); // Prevent default tab behavior (focus change)
                const textarea = e.target;
                const start = textarea.selectionStart;
                const end = textarea.selectionEnd;
                const value = textarea.value;
                if (e.shiftKey) {
                    // Shift+Tab: Remove indentation
                    handleShiftTabIndentation(textarea, start, end, value);
                } else {
                    // Tab: Add indentation
                    handleTabIndentation(textarea, start, end, value);
                }
                collaborationManager.updateLocalCursor();
            }
        });

        // Handle text input events
        editor.addEventListener('input', (e) => {
            // Letters still being composed wait for their word
            if (collaborationManager.isReceivingUpdate) debouncedSave(e.target.value, 5000); else textTyped();
        });
    
        // Handle composition events (for IME input)
        editor.addEventListener('compositionstart', () => {
            collaborationManager.isReceivingUpdate = true;
        });
        
        editor.addEventListener('compositionend', () => {
            collaborationManager.isReceivingUpdate = false;
            textTyped();
        });
    }

    /* Notepad Controls */
    // Create new notepad
    let nextPadId = null; // Kept until the server answers, so trying again cannot make a second pad
    const createNotepad = oneAtATime(async () => {
        nextPadId ||= newPadId();
        const { status, data: pad } = await ask('POST', '/api/notepads', { id: nextPadId });
        if (status !== 200 || !pad?.id || !pad.name) {
            toaster.show('Could not make a new pad. Try again.', 'error', false, 4000);
            return;
        }
        nextPadId = null;
        if (!await refreshList()) showList([...currentNotepads, { id: pad.id, name: pad.name }]);
        collaborationManager.tell({ type: 'notepad_change' });
        toaster.show(`New notepad: ${pad.name}`, 'success');
        await selectNotepad(pad.id);
    }, 600);

    // Rename notepad. Answers whether the server took the name.
    const renameNotepad = oneAtATime(async (newName) => {
        const id = dialogPad?.id;
        if (!id) return false;
        const { status, data: result } = await ask('PUT', `/api/notepads/${encodeURIComponent(id)}`, { name: newName });
        if (status !== 200 || !result?.name) {
            toaster.show('Not renamed. Try again, or try a shorter name.', 'error', false, 4000);
            return false;
        }
        if (!await refreshList()) showList(currentNotepads.map(np => np.id === id ? { ...np, name: result.name } : np));

        if (id === currentNotepadId) updateUrlWithNotepad(result.name);

        // Broadcast the rename to other users (use the final name from server)
        collaborationManager.tell({ type: 'notepad_rename', notepadId: id, newName: result.name });

        // The backend modified the name for uniqueness
        if (result.name !== newName) toaster.show(`Name changed to "${result.name}" to ensure uniqueness`);
        else toaster.show('Renamed notepad');
        return true;
    });

    // Save state is the cloud icon beside the note picker, never a toast: saved, pending (edits waiting for the
    // debounce), saving, or error (red; a click retries). A failed save still gets one toast, since it can lose work.
    function showSaveState() {
        let state = currentNotepadId ? padSaver.state(currentNotepadId) : startFailed ? 'error' : 'loading';
        const other = state === 'saved' && padSaver.failing()[0];
        if (other) state = 'error';
        const labels = {
            loading: 'Loading pads…',
            saved: `Saved ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`,
            pending: 'Unsaved changes',
            saving: 'Saving…',
            error: !currentNotepadId ? 'Could not load your pads. Click to try again'
                : other ? `"${other.name}" is not saved. Click to try again` : 'Not saved. Click to try again',
        };
        saveStatus.dataset.state = state;
        saveStatus.setAttribute('aria-label', labels[state]);
        saveStatus.setAttribute('data-tooltip', labels[state]);
    }

    // Keep the open pad's words; they go to the server after a pause in typing.
    function debouncedSave(content, pause) {
        if (currentNotepadId) padSaver.typed(currentNotepadId, currentNotepadName, content, pause);
        askManager.noteChanged();
    }

    // Send what is waiting, for every pad, and catch up with what other devices saved.
    function syncNow(asked) {
        if (!currentNotepadId) return startPads();
        padSaver.retry(asked);
        showSaveState();
        return refreshPad();
    }

    // Delete notepad
    const deleteNotepad = oneAtATime(async () => {
        const { id, name } = dialogPad || {};
        if (!id) return;
        if (id === 'default') {
            toaster.show('Cannot delete the default notepad', 'error');
            return;
        }
        const { status } = await ask('DELETE', `/api/notepads/${encodeURIComponent(id)}`);
        if (status !== 200) {
            toaster.show('Error deleting notepad', 'error', true);
            return;
        }
        hideModal(deleteModal); // Before another pad opens: a second tap must not reach that one
        padSaver.forget(id);
        collaborationManager.tell({ type: 'notepad_delete', notepadId: id, notepadName: name });
        toaster.show('Notepad deleted');
        if (id === currentNotepadId) await openAnotherPad(); else await refreshList();
    });

    // Download file with specified extension
    function downloadNotepad(extension) {
        const notepadName = currentNotepadName;
        const content = editor.value;
        
        // Strip any existing extension from notepad name
        const baseName = notepadName.includes('.')
            ? notepadName.substring(0, notepadName.lastIndexOf('.'))
            : notepadName;
        
        const blob = new Blob([content], { type: 'text/plain' });
        const url = window.URL.createObjectURL(blob);
        
        const a = document.createElement('a');
        a.href = url;
        a.download = `${baseName}.${extension}`;
        document.body.appendChild(a);
        a.click();
        
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
        
        toaster.show('Downloading...');
    };

    // Print current notepad
    async function printNotepad() {
        const notepadName = currentNotepadName;
        const content = editor.value;
        const currentSettings = settingsManager.getSettings();
        const currentTheme = document.documentElement.getAttribute('data-theme') || 'light';
        
        const printWindow = window.open('', '_blank');

        try {
            const { formattedContent, mainStyles, previewStyles, highlightStyles, printStyles } = 
                await (await loadPreview()).preparePrintContent(content, notepadName, currentSettings, currentTheme);
            
            printWindow.document.write(`
                <!DOCTYPE html>
                <html data-theme="${currentTheme}">
                <head>
                    <title>${notepadName.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</title>
                    <style>
                        /* Main application styles */
                        ${mainStyles}
                        
                        /* Preview styles */
                        ${previewStyles}
                        
                        /* Highlight.js theme styles */
                        ${highlightStyles}
                        
                        /* Dynamic print styles with injected preview styles */
                        ${printStyles}
                    </style>
                </head>
                <body>
                    <div id="preview-pane">
                        ${formattedContent}
                    </div>
                </body>
                </html>
            `);
            
            printWindow.document.close();
            printWindow.focus();
            
            setTimeout(() => {
                printWindow.print();
                printWindow.close();
            }, 250);

            toaster.show('Printing...');
        } catch (error) {
            console.error('Error preparing print content:', error);
            toaster.show('Error preparing print', 'error');
            printWindow.close();
        }
    };

    // Open a pad. The editor, the picker and the pad that words are saved to change together, once the new pad is
    // really there; until then, and when it fails, the pad on screen stays and keeps what is typed.
    async function selectNotepad(id, { updateUrl = true, quiet = false } = {}) {
        const turn = ++selectTurn;
        if (currentNotepadId) notepadSelector.value = currentNotepadId;
        if (id === currentNotepadId) {
            editor.focus();
            await refreshPad();
            return true;
        }
        const name = currentNotepads.find(np => np.id === id)?.name || 'that pad';
        const slow = setTimeout(() => { if (turn === selectTurn && !quiet) toaster.show(`Opening "${name}"…`, 'success', false, 1500); }, 600);
        if (currentNotepadId) padSaver.flush(currentNotepadId);
        while (padSaver.settled(id)) await padSaver.settled(id); // Its own last words first, or the older text would come back
        const { status, data } = await ask('GET', `/api/notes/${encodeURIComponent(id)}`);
        clearTimeout(slow);
        if (turn !== selectTurn) return false;
        if (status !== 200 || typeof data?.content !== 'string') {
            if (!quiet) toaster.show(status === 404 ? `"${name}" was deleted on another device.`
                : `Could not open "${name}". Check your connection and try again.`, 'error', false, 5000);
            if (status === 404) await refreshList();
            return false;
        }
        if (currentNotepadId) padSaver.flush(currentNotepadId); // Typed while the new pad was on its way

        currentNotepadId = collaborationManager.currentNotepadId = id;
        currentNotepadName = name;
        startFailed = false;
        offlineControls(false);
        showPadStatus('');
        editor.value = padSaver.open(id, data);
        editor.readOnly = false;
        previousEditorValue = editor.value;
        previewManager?.updatePreviewIfActive(editor.value);

        // Load undo/redo stacks for the selected notepad
        undoStack = loadUndoStack(id);
        redoStack = loadRedoStack(id);
        padChanged();

        editor.focus();
        notepadSelector.value = id;
        showSaveState();
        collaborationManager.updateLocalCursor();
        if (updateUrl) updateUrlWithNotepad(name);
        return true;
    }

    function getNextNotepadIndex(forward = true) {
        const options = notepadSelector.options;
        const currentIndex = notepadSelector.selectedIndex;
        let newIndex;
        if (forward)
            newIndex = (currentIndex + 1) % options.length;
        else // backwards
            newIndex = (currentIndex - 1 + options.length) % options.length;

        return newIndex;
    }

    async function selectNextNotepad(forward = true) {
        const next = notepadSelector[getNextNotepadIndex(forward)];
        if (next) await selectNotepad(next.value);
    }

    // One window is open at a time. What is behind it is inert: no Tab, click or screen reader gets there. Not
    // showModal(): that would also silence the messages, and take the window out of the part of the screen a phone's keyboard leaves.
    let openModal = null, openedFrom = null;
    const behindModals = document.querySelectorAll('.container > header, .container > main, #ask');

    function showModal(modal, inputToFocus) {
        closeAllModals();
        openModal = modal;
        openedFrom = document.activeElement;
        modal.classList.add('visible'); // Before show(), or Safari finds nothing in it to focus
        modal.show();
        behindModals.forEach((part) => { part.inert = true; });
        inputToFocus?.focus();
    }

    // Closes this window if it is the open one, and puts the focus back where it was.
    function hideModal(modal, toastMessage) {
        if (toastMessage) toaster.show(toastMessage);
        if (!modal || modal !== openModal) return false;
        openModal = null;
        modal.classList.remove('visible');
        behindModals.forEach((part) => { part.inert = false; });
        modal.close();
        if (modal === searchManager.searchModal) searchManager.closed();
        (openedFrom && openedFrom !== document.body ? openedFrom : editor).focus(); // Safari does not focus a clicked button
        return true;
    }

    const closeAllModals = () => hideModal(openModal);

    // Tab goes around inside the open window.
    function keepTabInside(e) {
        const fields = [...openModal.querySelectorAll('button, input')], at = fields.indexOf(document.activeElement);
        const edge = e.shiftKey ? 0 : fields.length - 1;
        if (at !== -1 && at !== edge) return;
        e.preventDefault();
        fields[e.shiftKey ? fields.length - 1 : 0].focus();
    }

    // Enter pressed here, on purpose: not held down since the button that opened the window, and not the one that
    // finishes a word in an input method. Listen on keydown: the keyup may belong to a press made before the window opened.
    const isEnter = (e) => e.key === 'Enter' && !e.repeat && !e.isComposing;

    function addNotepadControlsEventListeners() {
        // A held Enter presses a button once. The window it closes gives the focus back to its button, which would open it again.
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && e.repeat && e.target.closest?.('button')) e.preventDefault();
        });

        copyLinkBtn.addEventListener('click', copyCurrentNotepadLink);
        
        notepadSelector.addEventListener('change', async (e) => {
            await selectNotepad(e.target.value);
        });
    
        newNotepadBtn.addEventListener('click', createNotepad);
    
        renameNotepadBtn.addEventListener('click', () => {
            dialogPad = currentNotepadId && { id: currentNotepadId, name: currentNotepadName };
            renameInput.value = currentNotepadName;
            showModal(renameModal, renameInput);
        });
        renameInput.addEventListener('keydown', async (e) => {
            if (isEnter(e)) {
                e.preventDefault();
                const newName = renameInput.value.trim();
                if (newName) {
                    if (await renameNotepad(newName)) hideModal(renameModal);
                }
            }
        });
        renameCancel.addEventListener('click', () => {
            hideModal(renameModal);
        });
        renameConfirm.addEventListener('click', async () => {
            const newName = renameInput.value.trim();
            if (newName) {
                if (await renameNotepad(newName)) hideModal(renameModal);
            }
        });
        
        deleteNotepadBtn.addEventListener('click', () => {
            if (currentNotepadId === 'default') {
                toaster.show('Cannot delete the default notepad', 'error');
                return;
            }

            document.querySelectorAll('.modal-ws-count').forEach(m => m.remove());
            if (collaborationManager.getWSCount() > 1) {
                const modalMessage = deleteModal.querySelector('.modal-message');
                const prependMessage = document.createElement('p');
                prependMessage.classList.add('modal-ws-count', 'modal-message');
                prependMessage.innerHTML = '<br/><strong>One or more Collaborators are connected<strong><br/>';
                modalMessage.parentNode.insertBefore(prependMessage, modalMessage);
            }
            dialogPad = currentNotepadId && { id: currentNotepadId, name: currentNotepadName };
            showModal(deleteModal, deleteCancel);
        });
        deleteCancel.addEventListener('click', () => {
            hideModal(deleteModal);
        });
        deleteConfirm.addEventListener('click', async () => {
            await deleteNotepad();
        });
    
        downloadNotepadBtn.addEventListener('click', () => {
            showModal(downloadModal, downloadCancel);
        });
        downloadCancel.addEventListener('click', () => {
            hideModal(downloadModal);
        });
        downloadTxt.addEventListener('click', () => {
            // Download as TXT
            downloadNotepad('txt');
            hideModal(downloadModal);
        })
        downloadMd.addEventListener('click', () => {
            // Download as MD
            downloadNotepad('md');
            hideModal(downloadModal);
        });

        // The phone is back on a network or back on screen: retry a failed save and reconnect live sync now.
        // On its way off screen: send what waits, since the page may not come back.
        const backOnline = () => {
            if (document.visibilityState === 'hidden') return padSaver.flush();
            syncNow();
            collaborationManager.reconnectNow();
        };
        window.addEventListener('online', backOnline);
        window.addEventListener('pagehide', () => padSaver.flush());
        document.addEventListener('visibilitychange', backOnline);

        saveStatus.addEventListener('click', () => syncNow(true));
        window.addEventListener('beforeunload', (e) => {
            if (padSaver.any()) e.preventDefault();
        });

        printNotepadBtn.addEventListener('click', () => {
            printNotepad();
        });

        settingsButton.addEventListener('click', () => {
            showModal(settingsModal, settingsEnableRemoteConnectionMessages); // First: loading applies them, and that focuses the editor
            settingsManager.loadSettings();
        });
        settingsCancel.addEventListener('click', () => {
            hideModal(settingsModal);
        });
        settingsReset.addEventListener('click', () => {
            settingsManager.loadSettings(true); // true resets to default
            hideModal(settingsModal, 'Settings reset');
        });
        settingsSave.addEventListener('click', () => {
            settingsManager.saveSettings();
            hideModal(settingsModal, 'Settings Saved');
        });
        settingsEnableRemoteConnectionMessages.addEventListener('keydown', (e) => {
            if (isEnter(e)) {
                e.preventDefault();
                settingsManager.saveSettings();
                hideModal(settingsModal, 'Settings Saved');
            }
        });
    }

    function addShortcutEventListeners() {
        document.addEventListener('keydown', async (e) => {
            if (e.key === 'Escape' && !closeAllModals()) editor.focus();
            if (e.key === 'Tab' && openModal) keepTabInside(e);

            const windowsModifier = e.ctrlKey;
            const macModifier = e.metaKey;

            if ((windowsModifier && e.altKey) || (macModifier && e.ctrlKey)) {
                /* For browser-reserved shortcuts 
                Windows: Ctrl + Alt
                Mac: Command + Ctrl
                */
               switch(e.key) {
                    case 'n': {
                        e.preventDefault();
                        createNotepad();
                        break;
                    }
                    case 'r': {
                        e.preventDefault();
                        renameNotepadBtn.click();
                        break;
                    }
                    case 'a': {
                        e.preventDefault();
                        downloadNotepadBtn.click();
                        break;
                    }
                    case 'm': {
                        e.preventDefault();
                        previewMarkdownBtn.click();
                        break;
                    }
                    case 'x': {
                        e.preventDefault();
                        deleteNotepadBtn.click();
                        break;
                    }
                    case 'ArrowUp': {
                        e.preventDefault();
                        selectNextNotepad(false); // selects previous notepad
                        break;
                    }
                    case 'ArrowDown': {
                        e.preventDefault();
                        selectNextNotepad();
                        break;
                    }
                    case ',': {
                        e.preventDefault();
                        settingsButton.click();
                        break;
                    }
                    default:
                        break;
               }
            }
            else if (windowsModifier || macModifier) {
                switch(e.key) {
                    case 's': {
                        e.preventDefault();
                        await syncNow(true);
                        break;
                    }
                    case 'p': {
                        e.preventDefault();
                        printNotepad();
                        break;
                    }
                    case 'k': {
                        e.preventDefault();
                        searchManager.openModal();
                        break;
                    }
                    case 'j': {
                        if (!askManager.enabled) break;
                        e.preventDefault();
                        askManager.focus();
                        break;
                    }
                    default:
                        break;
                }
            }
        });
    }

    function addThemeEventListeners() {
        // Theme toggle handler
        themeToggle.addEventListener('click', () => {
            currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', currentTheme);
            document.documentElement.setAttribute('data-ui-scheme', currentTheme);
            document.getElementById('theme-color')?.setAttribute('content', currentTheme === 'dark' ? '#0a0d13' : '#eef1f7');
            previewManager?.updateHighlightTheme(currentTheme);
            previewManager?.updatePreviewStyles();
            storageManager.save(THEME_KEY, currentTheme);
        });
    }

    async function registerServiceWorker() {
        // Helper function to check service worker version
        const checkServiceWorkerVersion = async (currentAppVersion) => {
            if (navigator.serviceWorker.controller) {
                const messageChannel = new MessageChannel();
                
                messageChannel.port1.onmessage = (event) => {
                    const { updated, firstInstall, version } = event.data;
                    console.log('Service worker version check result:', { updated, firstInstall, version });
                    
                    // Update header title tooltip with current version
                    const headerTitle = document.getElementById('header-title');
                    headerTitle.setAttribute('data-tooltip', `Version: ${version}`);
                    
                    if (updated && !firstInstall) {
                        console.log('Cache updated - reloading page');
                        toaster.show('App updated! Reloading...');
                        setTimeout(() => {
                            window.location.reload();
                        }, 1000);
                    } else if (updated && firstInstall) {
                        console.log('Cache installed for the first time');
                    }
                };
                
                navigator.serviceWorker.controller.postMessage(
                    { 
                        type: 'CHECK_VERSION',
                        currentVersion: currentAppVersion 
                    }, 
                    [messageChannel.port2]
                );
            }
        };

        // Register PWA Service Worker
        if ("serviceWorker" in navigator) {
           try {
               const registration = await navigator.serviceWorker.register("/service-worker.js");
               console.log("Service Worker registered:", registration.scope);
               
               // Get the current app version from config
               const configResponse = await fetchWithPin('/api/config');
               const config = await configResponse.json();
               const currentAppVersion = config.version;
               
               // Check for updates
               registration.addEventListener('updatefound', () => {
                   console.log('Service Worker update found');
                   const newWorker = registration.installing;
                   
                   newWorker.addEventListener('statechange', () => {
                       if (newWorker.state === 'installed') {
                           if (navigator.serviceWorker.controller) {
                               // New service worker is installed, but old one is still controlling
                               console.log('New service worker available, will activate on next page load');
                               // The service worker will handle the cache update and page reload
                           } else {
                               // First service worker installation
                               console.log('Service worker installed for the first time');
                           }
                       }
                   });
               });

               // Listen for service worker controller changes
               navigator.serviceWorker.addEventListener('controllerchange', () => {
                   console.log('Service worker controller changed - new version active');
                   // Wait a bit for the new service worker to be ready, then check version
                   setTimeout(() => {
                       checkServiceWorkerVersion(currentAppVersion);
                   }, 100);
               });

               // Wait for service worker to be ready, then check version
               await navigator.serviceWorker.ready;
               
               // Initial version check
               await checkServiceWorkerVersion(currentAppVersion);
           } catch (err) {
               console.log("Service Worker registration failed:", err);
               // Fallback: set version from config if service worker fails
               try {
                   const configResponse = await fetchWithPin('/api/config');
                   const config = await configResponse.json();
                   const headerTitle = document.getElementById('header-title');
                   headerTitle.setAttribute('data-tooltip', `Version: ${config.version} (no cache)`);
               } catch (configErr) {
                   console.log("Config fetch failed:", configErr);
               }
           }

           // Listen for messages from service worker
           navigator.serviceWorker.addEventListener('message', event => {
               if (event.data && event.data.type === 'CACHE_UPDATED') {
                   // Update tooltip with the new version
                   if (event.data.version) {
                       const headerTitle = document.getElementById('header-title');
                       headerTitle.setAttribute('data-tooltip', `Version: ${event.data.version}`);
                   }
                   
                   if (event.data.reload) {
                       console.log('Cache updated - reloading page');
                       toaster.show('App updated! Reloading...');
                       setTimeout(() => {
                           window.location.reload();
                       }, 1000);
                   }
               } else if (event.data && event.data.type === 'CACHE_INSTALLED') {
                   // Update tooltip with the new version
                   if (event.data.version) {
                       const headerTitle = document.getElementById('header-title');
                       headerTitle.setAttribute('data-tooltip', `Version: ${event.data.version}`);
                   }
                   
                   console.log('Cache installed for the first time');
               }
           });
       }
    }
    
    function addBrowserNavigationListener() {
        // Handle browser back/forward buttons
        window.addEventListener('popstate', async () => {
            const pad = padFromUrl(currentNotepads, new URLSearchParams(window.location.search));
            if (pad && pad.id !== currentNotepadId) {
                await selectNotepad(pad.id, { updateUrl: false });
            }
        });
    };

    function addEventListeners() {
        addThemeEventListeners();
        addEditorEventListeners();
        addNotepadControlsEventListeners();
        addShortcutEventListeners();
        addBrowserNavigationListener();
        searchManager.addEventListeners();
        previewMarkdownBtn.addEventListener('click', () => showPreview(true));
    }

    function detectOS() {
        const userAgent = navigator.userAgent;
        const isMac = /Macintosh|Mac OS X/i.test(userAgent);
        return isMac;
    }

    function setupToolTips() {
        // Check if it's a mobile device using a media query or pointer query
        const isMobile = window.matchMedia('(max-width: 585px)').matches || window.matchMedia('(pointer: coarse)').matches;
        if (isMobile) return;

        const isMac = detectOS();
        
        tooltips.forEach((element) => {
            let tooltipText = element.getAttribute('data-tooltip');
            const shortcutsStr = element.getAttribute('data-shortcuts');

            if (tooltipText && shortcutsStr) {
                try {
                    const shortcuts = JSON.parse(shortcutsStr);
                    let shortcutToUse = isMac ? shortcuts.mac : shortcuts.win;
    
                    if (shortcutToUse) {
                        tooltipText = tooltipText.replace(`{shortcut}`, shortcutToUse);
                        element.setAttribute('data-tooltip', tooltipText);
                    } else {
                        console.warn(`No shortcut found for ${isMac ? 'mac' : 'win'}`);
                    }
    
                } catch (error) {
                    console.error("Error parsing shortcuts:", error);
                }
            }

            let tooltip = document.createElement('div');
            tooltip.classList.add('tooltip');
            document.body.appendChild(tooltip);
    
            element.addEventListener('mouseover', (e) => {
                tooltip.textContent = element.getAttribute('data-tooltip');
                tooltip.style.left = e.pageX + 10 + 'px';
                tooltip.style.top = e.pageY + 10 + 'px';
                tooltip.classList.add('show');
            });
            element.addEventListener('mouseout', () => {
                tooltip.classList.remove('show');
            });
        });
    }
    
    function applySettings(currentSettings) {
        // Use the new preview mode setting directly
        const previewMode = currentSettings.defaultMarkdownPreviewMode || 'off';
        if (previewManager || previewComing || previewMode !== 'off') showPreview(false, previewMode, false);
    };

    // Initialize the app
    const initializeApp = async () => {
        editor.readOnly = true; // Until a pad is open, words typed here would belong to none
        await padSaver.restore();
        setupToolTips();
        addEventListeners();
        appSettings = settingsManager.loadSettings();

        fetch(`/api/config`)
            .then(response => response.json())
            .then(config => {
                if (config.error) throw new Error(config.error);

                document.getElementById('page-title').textContent = config.siteTitle;
                document.getElementById('header-title').textContent = config.siteTitle;
                if (config.ai) askManager.enable();
            })
            .catch(err => {
                console.error('Error loading site configuration:', err);
            });
        startPads();
        
        applySettings(appSettings);
        await registerServiceWorker();
    };

    // Start the app
    initializeApp();
});
