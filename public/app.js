import { OperationsManager, OperationType } from './managers/operations.js';
import { CollaborationManager } from './managers/collaboration.js';
import { CursorManager } from './managers/cursor-manager.js';
import { ToastManager } from './managers/toaster.js';
import SearchManager from './managers/search.js';
import StorageManager from './managers/storage.js';
import SettingsManager from './managers/settings.js'
import ConfirmationManager from './managers/confirmation.js';
import { PreviewManager } from './managers/preview.js';
import { AskManager } from './managers/ask.js';
import { PadSaver, newPadId } from './managers/pad-saver.js';
import { marked } from '/js/marked/marked.esm.js';

document.addEventListener('DOMContentLoaded', async () => {
    const DEBUG = false;
    const THEME_KEY = 'dumbpad_theme';
    let appSettings = {};
    const editorContainer = document.getElementById('editor-container');
    const editor = document.getElementById('editor');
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
    let previousEditorValue = editor.value;
    let currentNotepads = []; // Global array to hold current notepads list
    let isHandlingTabOperation = false; // Flag to prevent input event interference with tab operations

    // Initialize managers
    const operationsManager = new OperationsManager();
    operationsManager.DEBUG = DEBUG;
    const cursorManager = new CursorManager({ editor });
    cursorManager.DEBUG = DEBUG;
    const storageManager = new StorageManager();
    let currentTheme =  storageManager.load(THEME_KEY);
    const settingsManager = new SettingsManager(storageManager, applySettings);
    const confirmationManager = new ConfirmationManager();
    const searchManager = new SearchManager(fetchWithPin, selectNotepad, closeAllModals);
    
    // Initialize preview manager
    const previewManager = new PreviewManager({
        editor,
        editorContainer,
        previewContainer,
        previewPane,
        previewMarkdownBtn,
        toaster,
        collaborationManager: null, // Will be set after collaboration manager is created
        marked
    });
    previewManager.DEBUG = DEBUG;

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
            previousEditorValue = editor.value;
            padSaver.heard(currentNotepadId, currentNotepadName, editor.value);
            previewManager.updatePreviewIfActive(editor.value);
        },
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
            saved: (id) => collaborationManager.tell({ type: 'update', notepadId: id }),
            failed: ({ id, name }, tooLong) => {
                const here = id === currentNotepadId;
                const message = tooLong ? `${here ? 'This pad' : `"${name}"`} is too long to save. Move part of it to another pad.`
                    : here ? 'Not saved: check your connection' : `"${name}" is not saved yet. It is kept here and sent when the connection is back.`;
                toaster.show(message, 'error', false, here && !tooLong ? 4000 : 8000);
            },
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
                }
                toaster.show(why === 'gone' ? `Your words are now in "${pad.name}".`
                    : `${here ? 'This pad' : `"${was}"`} was also changed on another device. Your version is now in "${pad.name}".`, 'success', false, 8000);
                if (why === 'gone') collaborationManager.tellDeleteReverted(from, was);
                else collaborationManager.tell({ type: 'notepad_change' });
                await refreshList();
            },
        },
    });

    // Ask (managers/ask.js). Its text goes in through the editor's own input path, so collaborators, undo and
    // autosave see it like typing.
    const askManager = new AskManager({
        fetchWithPin,
        editor,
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
    
    // Set collaboration manager reference in preview manager
    previewManager.collaborationManager = collaborationManager;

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
                ...(text && { headers: { 'Content-Type': 'application/json' }, body: text }),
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
        try {
            const currentUrl = window.location.href;
            await navigator.clipboard.writeText(currentUrl);
            toaster.show('Link copied to clipboard', 'success');
        } catch (err) {
            // Fallback for older browsers
            const textArea = document.createElement('textarea');
            textArea.value = window.location.href;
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
        url.searchParams.set('id', notepadName);
        
        // Use pushState to update URL without reloading
        window.history.pushState({ notepadName }, '', url.toString());
    }

    // Handle query parameter selection on initial page load
    function handleQueryParameterSelection(notepadsList, defaultNotepadId) {
        const urlParams = new URLSearchParams(window.location.search);
        const requestedId = urlParams.get('id');
        
        if (requestedId) {
            // Try to find notepad by ID first, then by name (case-insensitive)
            const foundNotepad = notepadsList.find(np => 
                np.id === requestedId || np.name.toLowerCase() === requestedId.toLowerCase()
            );
            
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
    async function refreshList() {
        const { status, data } = await ask('GET', '/api/notepads');
        if (status !== 200 || !Array.isArray(data?.notepads_list)) return null;
        showList(data.notepads_list);
        // Gone while this page did not hear of it.
        if (currentNotepadId && !currentNotepads.some(np => np.id === currentNotepadId)) currentPadGone();
        return data;
    }

    function showList(notepadsList) {
        currentNotepads = notepadsList;
        currentNotepadName = currentNotepads.find(np => np.id === currentNotepadId)?.name ?? currentNotepadName;
        notepadSelector.replaceChildren(...currentNotepads.map(pad => new Option(pad.name, pad.id)));
        if (currentNotepadId) notepadSelector.value = currentNotepadId;
    }

    // Open the first pad, and keep trying: without one there is nowhere for words to go.
    let startTimer, wantedNotepadId, startFailed = false;
    const startPads = oneAtATime(async () => {
        clearTimeout(startTimer);
        const data = await refreshList();
        if (data) {
            wantedNotepadId ??= handleQueryParameterSelection(currentNotepads, data['note_history']);
            const pad = currentNotepads.find(np => np.id === wantedNotepadId) || currentNotepads.at(-1);
            if (pad) {
                notepadSelector.value = pad.id;
                await selectNotepad(pad.id, { quiet: startFailed });
            }
        }
        if (currentNotepadId) { startFailed = false; return; }
        if (!data && !startFailed) toaster.show('Could not load your pads. Check your connection.', 'error', false, 6000);
        startFailed = true;
        notepadSelector.selectedIndex = -1; // So that any pad can be picked meanwhile
        showSaveState();
        startTimer = setTimeout(startPads, 5000);
    });

    // The pad on screen was deleted or given up: open another one, or none.
    async function openAnotherPad() {
        currentNotepadId = collaborationManager.currentNotepadId = null;
        editor.readOnly = true;
        setEditorText('');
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
            padSaver.forget(id);
            await openAnotherPad();
        }
    }
    function askToKeep(name) {
        return confirmationManager.show(`"${name}" has been deleted on another device.\n\nKeep the words you have here in a new pad?`);
    }

    // The pad on screen may have changed elsewhere (this page slept, or another one saved): show the newer text,
    // unless words typed here are still on their way.
    async function refreshPad() {
        const id = currentNotepadId, shown = editor.value;
        if (!id || padSaver.has(id)) return;
        const { status, data } = await ask('GET', `/api/notes/${encodeURIComponent(id)}`);
        if (id !== currentNotepadId || padSaver.has(id) || editor.value !== shown || collaborationManager.isReceivingUpdate) return;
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
        previousEditorValue = editor.value;
        // The steps to undo are places in the old text.
        if (currentNotepadId) {
            saveUndoStack(undoStack = []);
            saveRedoStack(redoStack = []);
        }
        previewManager.updatePreviewIfActive(editor.value);
    }

    // Helper function to handle tab indentation
    function handleTabIndentation(textarea, start, end, value) {
        isHandlingTabOperation = true;
        let blockStart, blockEnd, originalText, replacementText;
        if (start === end) {
            // No selection: insert two spaces at cursor position
            blockStart = start;
            blockEnd = end;
            originalText = '';
            replacementText = '  ';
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
            replacementText = lines.slice(startLine, endLine + 1).join('\n');
            // Find the actual start and end positions of the selected lines
            blockStart = value.lastIndexOf('\n', start - 1) + 1;
            blockEnd = end === value.length ? value.length : (value.indexOf('\n', end) === -1 ? value.length : value.indexOf('\n', end));
            originalText = value.substring(blockStart, blockEnd);
            textarea.setSelectionRange(blockStart, blockEnd);
            textarea.setRangeText(replacementText, blockStart, blockEnd, 'end');
            // Adjust selection
            const addedChars = (endLine - startLine + 1) * 2;
            textarea.setSelectionRange(start + 2, end + addedChars);
        }
        // Send collaboration operations
        if (originalText !== replacementText) {
            if (originalText.length > 0) {
                const deleteOp = operationsManager.createOperation(
                    OperationType.DELETE,
                    blockStart,
                    originalText,
                    userId
                );
                collaborationManager.sendOperation(deleteOp);
            }
            if (replacementText.length > 0) {
                const insertOp = operationsManager.createOperation(
                    OperationType.INSERT,
                    blockStart,
                    replacementText,
                    userId
                );
                collaborationManager.sendOperation(insertOp);
            }
        }
        previousEditorValue = textarea.value;
        previewManager.updatePreviewIfActive(textarea.value);
        debouncedSave(textarea.value);
        setTimeout(() => { isHandlingTabOperation = false; }, 50);
    }

    // Helper function to handle shift+tab (unindent)
    function handleShiftTabIndentation(textarea, start, end, value) {
        isHandlingTabOperation = true;
        let blockStart, blockEnd, originalText, replacementText;
        if (start === end) {
            // No selection: remove indentation from current line
            const lineStart = value.lastIndexOf('\n', start - 1) + 1;
            const lineEnd = value.indexOf('\n', start);
            const lineText = value.substring(lineStart, lineEnd === -1 ? value.length : lineEnd);
            if (lineText.startsWith('  ')) {
                blockStart = lineStart;
                blockEnd = lineEnd === -1 ? value.length : lineEnd;
                originalText = lineText;
                replacementText = lineText.substring(2);
                textarea.setSelectionRange(blockStart, blockEnd);
                textarea.setRangeText(replacementText, blockStart, blockEnd, 'end');
                // Adjust cursor position
                const newCursorPos = Math.max(lineStart, start - 2);
                textarea.setSelectionRange(newCursorPos, newCursorPos);
                // Send collaboration operations
                if (originalText.length > 0) {
                    const deleteOp = operationsManager.createOperation(
                        OperationType.DELETE,
                        blockStart,
                        originalText,
                        userId
                    );
                    collaborationManager.sendOperation(deleteOp);
                }
                if (replacementText.length > 0) {
                    const insertOp = operationsManager.createOperation(
                        OperationType.INSERT,
                        blockStart,
                        replacementText,
                        userId
                    );
                    collaborationManager.sendOperation(insertOp);
                }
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
            replacementText = lines.slice(startLine, endLine + 1).join('\n');
            blockStart = value.lastIndexOf('\n', start - 1) + 1;
            blockEnd = end === value.length ? value.length : (value.indexOf('\n', end) === -1 ? value.length : value.indexOf('\n', end));
            originalText = value.substring(blockStart, blockEnd);
            textarea.setSelectionRange(blockStart, blockEnd);
            textarea.setRangeText(replacementText, blockStart, blockEnd, 'end');
            // Adjust selection
            const removedChars = (endLine - startLine + 1) * 2;
            const removedFromStart = lines[startLine].startsWith('  ') ? 2 : 0;
            const newStart = Math.max(0, start - removedFromStart);
            const newEnd = Math.max(newStart, end - removedChars);
            textarea.setSelectionRange(newStart, newEnd);
            // Send collaboration operations
            if (originalText.length > 0) {
                const deleteOp = operationsManager.createOperation(
                    OperationType.DELETE,
                    blockStart,
                    originalText,
                    userId
                );
                collaborationManager.sendOperation(deleteOp);
            }
            if (replacementText.length > 0) {
                const insertOp = operationsManager.createOperation(
                    OperationType.INSERT,
                    blockStart,
                    replacementText,
                    userId
                );
                collaborationManager.sendOperation(insertOp);
            }
        }
        previousEditorValue = textarea.value;
        previewManager.updatePreviewIfActive(textarea.value);
        debouncedSave(textarea.value);
        setTimeout(() => { isHandlingTabOperation = false; }, 50);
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
    function getInverseOperation(operation, value) {
        if (operation.type === OperationType.INSERT) {
            return {
                ...operation,
                type: OperationType.DELETE,
                text: operation.text,
                position: operation.position
            };
        } else if (operation.type === OperationType.DELETE) {
            return {
                ...operation,
                type: OperationType.INSERT,
                text: operation.text,
                position: operation.position
            };
        }
        return null;
    }

    // Undo handler
    function handleUndo() {
        undoStack = loadUndoStack();
        redoStack = loadRedoStack();
        if (undoStack.length === 0) return;
        const operation = undoStack.pop();
        // Apply the operation locally (undo)
        editor.value = operationsManager.applyOperation(operation, editor.value);
        previousEditorValue = editor.value;
        previewManager.updatePreviewIfActive(editor.value);
        debouncedSave(editor.value);
        // Push inverse to redo stack
        const inverse = getInverseOperation(operation, editor.value);
        if (inverse) {
            redoStack.push(inverse);
            saveRedoStack(redoStack);
        }
        saveUndoStack(undoStack);
        // Broadcast the actual operation being undone to remote users
        collaborationManager.sendOperation(operation);
    }

    // Redo handler
    function handleRedo() {
        undoStack = loadUndoStack();
        redoStack = loadRedoStack();
        if (redoStack.length === 0) return;
        const operation = redoStack.pop();
        // Apply the operation locally (redo)
        editor.value = operationsManager.applyOperation(operation, editor.value);
        previousEditorValue = editor.value;
        previewManager.updatePreviewIfActive(editor.value);
        debouncedSave(editor.value);
        // Push inverse to undo stack
        const inverse = getInverseOperation(operation, editor.value);
        if (inverse) {
            undoStack.push(inverse);
            saveUndoStack(undoStack);
        }
        saveRedoStack(redoStack);
        // Broadcast the actual operation being redone to remote users
        collaborationManager.sendOperation(operation);
    }

    function addEditorEventListeners() {
        // Track cursor position and selection
        editor.addEventListener('mouseup', () => collaborationManager.updateLocalCursor());
        editor.addEventListener('keyup', () => collaborationManager.updateLocalCursor());
        editor.addEventListener('click', () => collaborationManager.updateLocalCursor());
        editor.addEventListener('scroll', () => cursorManager.updateAllCursors());

        // Handle tab/shift-tab indentation
        editor.addEventListener('keydown', (e) => {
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
            // First: whatever goes wrong below, the words are kept. Letters still being composed wait for their word.
            debouncedSave(e.target.value, collaborationManager.isReceivingUpdate ? 5000 : undefined);
            if (collaborationManager.isReceivingUpdate) {
                if (DEBUG) console.log('Ignoring input event during remote update');
                return;
            }
            // Skip input handling if we're in the middle of a tab operation
            if (isHandlingTabOperation) {
                if (DEBUG) console.log('Ignoring input event during tab operation');
                return;
            }
            const target = e.target;
            const changeStart = target.selectionStart;
            if (!e.inputType) { // Set by a tool, not typed: there is no single change to pass on
                previousEditorValue = target.value;
                previewManager.updatePreviewIfActive(target.value);
                return;
            }
            // Handle different types of input
            if (e.inputType.startsWith('delete')) {
                const lengthDiff = previousEditorValue.length - target.value.length;
                if (lengthDiff > 0) {
                    let deletedContent;
                    let deletePosition;
                    if (e.inputType === 'deleteContentBackward') {
                        deletePosition = changeStart;
                        deletedContent = previousEditorValue.substring(deletePosition, deletePosition + lengthDiff);
                    } else {
                        deletePosition = changeStart;
                        deletedContent = previousEditorValue.substring(deletePosition, deletePosition + lengthDiff);
                    }
                    const operation = operationsManager.createOperation(
                        OperationType.DELETE,
                        deletePosition,
                        deletedContent,
                        userId
                    );
                    // Only send operation, do not apply locally (browser already did)
                    collaborationManager.sendOperation(operation);
                    // Push inverse to undo stack
                    const inverse = getInverseOperation(operation, target.value);
                    if (inverse) {
                        undoStack.push(inverse);
                        saveUndoStack(undoStack);
                    }
                    redoStack = [];
                    saveRedoStack(redoStack);
                }
            } else {
                let insertedText;
                let insertPosition = changeStart;
                if (e.inputType === 'insertFromPaste') {
                    const selectionDiff = previousEditorValue.length - target.value.length + e.data.length;
                    if (selectionDiff > 0) {
                        const deletePosition = changeStart - e.data.length;
                        const deletedContent = previousEditorValue.substring(deletePosition, deletePosition + selectionDiff);
                        const deleteOperation = operationsManager.createOperation(
                            OperationType.DELETE,
                            deletePosition,
                            deletedContent,
                            userId
                        );
                        collaborationManager.sendOperation(deleteOperation);
                        // Push inverse to undo stack
                        const inverse = getInverseOperation(deleteOperation, target.value);
                        if (inverse) {
                            undoStack.push(inverse);
                            saveUndoStack(undoStack);
                        }
                        redoStack = [];
                        saveRedoStack(redoStack);
                        insertPosition = deletePosition;
                    }
                    insertedText = e.data;
                } else if (e.inputType === 'insertLineBreak') {
                    insertedText = '\n';
                } else {
                    insertedText = e.data || target.value.substring(changeStart - 1, changeStart);
                }
                const operation = operationsManager.createOperation(
                    OperationType.INSERT,
                    insertPosition - (e.inputType === 'insertFromPaste' ? 0 : insertedText.length),
                    insertedText,
                    userId
                );
                // Only send operation, do not apply locally (browser already did)
                collaborationManager.sendOperation(operation);
                // Push inverse to undo stack
                const inverse = getInverseOperation(operation, target.value);
                if (inverse) {
                    undoStack.push(inverse);
                    saveUndoStack(undoStack);
                }
                redoStack = [];
                saveRedoStack(redoStack);
            }
            previousEditorValue = target.value;
            previewManager.updatePreviewIfActive(target.value);
            collaborationManager.updateLocalCursor();
        });
    
        // Handle composition events (for IME input)
        editor.addEventListener('compositionstart', () => {
            collaborationManager.isReceivingUpdate = true;
        });
        
        editor.addEventListener('compositionend', (e) => {
            collaborationManager.isReceivingUpdate = false;
            const target = e.target;
            const endPosition = target.selectionStart;
            const composedText = e.data;
            
            if (composedText) {
                const operation = operationsManager.createOperation(
                    OperationType.INSERT,
                    endPosition - composedText.length,
                    composedText,
                    userId
                );
                if (DEBUG) console.log('Created composition operation:', operation);
                collaborationManager.sendOperation(operation);
            }
    
            // Update markdown preview in real-time if in preview mode
            previewManager.updatePreviewIfActive(target.value);
        
            debouncedSave(target.value);
            collaborationManager.updateLocalCursor();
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
        const id = currentNotepadId;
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
        let state = currentNotepadId ? padSaver.state(currentNotepadId) : startFailed ? 'error' : 'saved';
        const other = state === 'saved' && padSaver.failing()[0];
        if (other) state = 'error';
        const labels = {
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
        const id = currentNotepadId, name = currentNotepadName;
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
        deleteModal.classList.remove('visible'); // Before another pad opens: a second tap must not reach that one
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
                await previewManager.preparePrintContent(content, notepadName, currentSettings, currentTheme);
            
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
        padSaver.flush(currentNotepadId);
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
        padSaver.flush(currentNotepadId); // Typed while the new pad was on its way

        currentNotepadId = collaborationManager.currentNotepadId = id;
        currentNotepadName = name;
        operationsManager.clearPendingOperations(); // They are places in the other pad's text
        editor.value = padSaver.open(id, data);
        editor.readOnly = false;
        previousEditorValue = editor.value;
        previewManager.updatePreviewIfActive(editor.value);

        // Load undo/redo stacks for the selected notepad
        undoStack = loadUndoStack(id);
        redoStack = loadRedoStack(id);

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

    function hideModal(modal, toastMessage) {
        modal.classList.remove('visible');
        if (toastMessage) toaster.show(toastMessage);
        editor.focus();
    }

    function showModal(modal, inputToFocus) {
        closeAllModals() // close any open modals
        modal.classList.add('visible');
        if (inputToFocus) inputToFocus.focus();
    }

    function closeAllModals() {
        const modals = document.querySelectorAll('.modal');
        if (modals) modals.forEach(m => hideModal(m));
        searchManager.closeModal();
    }

    function addNotepadControlsEventListeners() {
        copyLinkBtn.addEventListener('click', copyCurrentNotepadLink);
        
        notepadSelector.addEventListener('change', async (e) => {
            await selectNotepad(e.target.value);
        });
    
        newNotepadBtn.addEventListener('click', createNotepad);
    
        renameNotepadBtn.addEventListener('click', () => {
            closeAllModals() // close any open modals
            renameInput.value = currentNotepadName;
            showModal(renameModal, renameInput);
        });
        renameInput.addEventListener('keyup', async (e) => {
            if (e.key === 'Enter') {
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
            settingsManager.loadSettings();
            showModal(settingsModal, settingsEnableRemoteConnectionMessages);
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
        settingsEnableRemoteConnectionMessages.addEventListener('keyup', (e) => {
            if (e.key === 'Enter') {
                settingsManager.saveSettings();
                hideModal(settingsModal, 'Settings Saved');
            }
        });
    }

    function addShortcutEventListeners() {
        document.addEventListener('keydown', async (e) => {
            if (e.key === 'Escape') closeAllModals();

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
            previewManager.updateHighlightTheme(currentTheme);
            previewManager.updatePreviewStyles();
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
        window.addEventListener('popstate', async (event) => {
            const urlParams = new URLSearchParams(window.location.search);
            const requestedId = urlParams.get('id');
            
            if (requestedId && currentNotepads.length > 0) {
                // Find notepad by name (case-insensitive) or ID
                const foundNotepad = currentNotepads.find(np => 
                    np.id === requestedId || np.name.toLowerCase() === requestedId.toLowerCase()
                );
                
                if (foundNotepad && foundNotepad.id !== currentNotepadId) {
                    // Don't update URL again since we're responding to a popstate
                    await selectNotepad(foundNotepad.id, { updateUrl: false });
                }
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
        previewManager.addEventListeners();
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
        previewManager.toggleMarkdownPreview(false, previewMode, false);
    };

    // Initialize the app
    const initializeApp = async () => {
        editor.readOnly = true; // Until a pad is open, words typed here would belong to none
        padSaver.restore();
        setupToolTips();
        addEventListeners();
        appSettings = settingsManager.loadSettings();

        fetch(`/api/config`)
            .then(response => response.json())
            .then(config => { // Load config and initialize markdown functionality
                if (config.error) throw new Error(config.error);

                document.getElementById('page-title').textContent = config.siteTitle;
                document.getElementById('header-title').textContent = config.siteTitle;
                if (config.ai) askManager.enable();
                
                return previewManager.initializeMarkdown(currentTheme, editor.value);
            })
            .catch(err => {
                console.error('Error loading site configuration:', err);
            })
            .then(startPads) // Load notepads after config and markdown is initialized
            .then(() => padSaver.retry()); // Words an earlier page could not send, for any pad
        
        applySettings(appSettings);
        previewManager.updatePreviewStyles();
        previewManager.updateHighlightTheme(currentTheme);
        await registerServiceWorker();
    };

    // Start the app
    initializeApp();
});
