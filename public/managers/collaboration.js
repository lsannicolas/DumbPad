export class CollaborationManager {
    constructor({ userId, userColor, currentNotepadId, operationsManager, editor, onNotepadChange, onPadSaved, onPadDeleted, onRemoteText,
            onUserDisconnect, onCursorUpdate, settingsManager, toaster
        })
    {
        this.userId = userId;
        this.userColor = userColor;
        this.currentNotepadId = currentNotepadId;
        this.operationsManager = operationsManager;
        this.editor = editor;
        this.onNotepadChange = onNotepadChange;
        this.onPadSaved = onPadSaved;
        this.onPadDeleted = onPadDeleted;
        this.onRemoteText = onRemoteText;
        this.onUserDisconnect = onUserDisconnect;
        this.onCursorUpdate = onCursorUpdate;
        this.settingsManager = settingsManager;
        this.toaster = toaster;
        this.wsCount = 1;

        this.ws = null;
        this.isReceivingUpdate = false;
        this.lastCursorUpdate = 0;
        this.CURSOR_UPDATE_INTERVAL = 50; // More frequent cursor updates
        this.DEBUG = false;
        
        // For cursor update debouncing
        this.cursorUpdateTimeout = null;

        // Websocket message queue to send messages when the connection is not open
        this.messageQueue = [];
        this.messageQueueTimer = null;
        this.debounceDelay = 200; // 200ms debounce delay
    }

    // Initialize WebSocket connection
    setupWebSocket() {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/ws`;
        
        if (this.DEBUG) {
            console.log('Attempting WebSocket connection to:', wsUrl);
        }
        
        this.ws = new WebSocket(wsUrl);
        this.setupWebSocketHandlers();
    }

    // Set up WebSocket event handlers
    setupWebSocketHandlers() {
        this.ws.onmessage = this.handleWebSocketMessage.bind(this);
        
        this.ws.onclose = () => {
            if (this.DEBUG) {
                console.log('WebSocket connection closed');
            }
            clearTimeout(this.messageQueueTimer);
            this.scheduleReconnect();
        };
        
        this.ws.onopen = () => {
            if (this.DEBUG) {
                console.log('WebSocket connection established');
            }
            this.reconnectDelay = 1000;
            this.updateLocalCursor();

            // Send any queued messages
            this.debounceSendQueue();

            // Changes made while the socket was down were not heard here.
            if (this.currentNotepadId) this.onPadSaved(this.currentNotepadId);
        };
        
        this.ws.onerror = (error) => {
            // No toast: on a phone the socket drops all the time and comes back on its own. Live sync is a
            // nicety; saving goes over HTTP and has its own icon.
            console.warn('WebSocket error:', error);
            clearTimeout(this.messageQueueTimer);
        };
    }

    // Reconnect after 1 s, doubling to 30 s while the network stays down.
    scheduleReconnect() {
        clearTimeout(this.reconnectTimer);
        this.reconnectDelay = Math.min((this.reconnectDelay || 1000) * 2, 30000);
        this.reconnectTimer = setTimeout(() => this.setupWebSocket(), this.reconnectDelay / 2);
    }

    // Back online or back on screen: connect now instead of waiting out the delay.
    reconnectNow() {
        const state = this.ws ? this.ws.readyState : WebSocket.CLOSED;
        if (state === WebSocket.OPEN || state === WebSocket.CONNECTING) return;
        clearTimeout(this.reconnectTimer);
        this.reconnectDelay = 1000;
        this.setupWebSocket();
    }

    // Handle incoming WebSocket messages
    handleWebSocketMessage(event) {
        try {
            const data = JSON.parse(event.data);
            if (this.DEBUG) {
                console.log('Received WebSocket message:', data);
            }

            if (data.type === 'user_connected') {
                if (data.count > 1) {
                    this.toastRemoteConnection(true, data);
                    this.wsCount = data.count;
                }
            }
            
            if (data.type === 'cursor' && data.notepadId === this.currentNotepadId) {
                this.handleCursorUpdate(data);
            }
            else if (data.type === 'ack') {
                this.handleOperationAck(data);
            }
            else if (data.type === 'operation' && data.notepadId === this.currentNotepadId) {
                this.handleRemoteOperation(data);
            }
            else if (data.type === 'update') {
                this.onPadSaved(data.notepadId);
            }
            else if (data.type === 'notepad_rename' || data.type === 'notepad_change') {
                this.onNotepadChange();
            }
            else if (data.type === 'notepad_delete') {
                // notify other users on the same notepad of the deletion
                this.onPadDeleted(data.notepadId);
            }
            else if (data.type === 'notify_delete_revert') {
                const message = `${data.notepadName} delete has been reverted by a remote user`;
                this.toaster.show(message, 'error', false, 5000);
                this.onNotepadChange();
            }
            else if (data.type === 'user_disconnected') {
                this.onUserDisconnect(data.userId);
                this.toastRemoteConnection(false, data);
                this.wsCount = data.count;
            }
        } catch (error) {
            console.error('WebSocket message error:', error);
        }
    }

    // Handle cursor updates from other users
    handleCursorUpdate(data) {
        // Enhanced logging for cursor updates
        if (this.DEBUG) {
            console.log('Cursor update debug:', {
                receivedUserId: data.userId,
                ourUserId: this.userId,
                receivedType: typeof data.userId,
                ourType: typeof this.userId,
                isOurs: data.userId === this.userId
            });
        }
        
        // Ignore cursor updates from our own user ID
        if (data.userId === this.userId) {
            if (this.DEBUG) {
                console.log('Ignoring our own cursor update');
            }
            return;
        }
        
        if (this.DEBUG) {
            console.log('Updating cursor for user:', data.userId, 'at position:', data.position);
        }
        
        this.onCursorUpdate(data.userId, data.position, data.color);
    }

    // Handle operation acknowledgments from the server
    handleOperationAck(data) {
        if (this.DEBUG) {
            console.log('Operation acknowledged:', data.operationId);
        }
        this.operationsManager.handleOperationAck(data.operationId, data.serverVersion);
    }

    // Handle operations from other users
    handleRemoteOperation(data) {
        if (data.userId !== this.userId) {
            if (this.DEBUG) {
                console.log('Applying remote operation:', data.operation);
            }
            this.isReceivingUpdate = true;
            
            // Transform operation against pending operations
            let operation = data.operation;
            const pendingOps = this.operationsManager.getPendingOperations();
            
            for (const pending of pendingOps) {
                const transformed = this.operationsManager.transformOperation(operation, pending);
                if (transformed) {
                    operation = transformed;
                } else {
                    if (this.DEBUG) {
                        console.log('Operation was nullified by transformation');
                    }
                    this.isReceivingUpdate = false;
                    return;
                }
            }
            
            // Save current cursor position
            const currentPos = this.editor.selectionStart;
            const currentEnd = this.editor.selectionEnd;
            
            // Apply the operation
            this.editor.value = this.operationsManager.applyOperation(operation, this.editor.value);
            
            // Adjust cursor position based on operation type and position
            let newPos = currentPos;
            let newEnd = currentEnd;
            
            if (operation.type === 'insert') {
                if (operation.position < currentPos) {
                    newPos += operation.text.length;
                    newEnd += operation.text.length;
                }
            } else if (operation.type === 'delete') {
                if (operation.position < currentPos) {
                    newPos = Math.max(operation.position, 
                        currentPos - operation.text.length);
                    newEnd = Math.max(operation.position, 
                        currentEnd - operation.text.length);
                }
            }
            
            // Restore adjusted cursor position
            this.editor.setSelectionRange(newPos, newEnd);
            
            this.isReceivingUpdate = false;
            this.onRemoteText();
            this.updateLocalCursor();
        }
    }

    // Send an operation to the server. A retry goes out for the pad it was typed in, not the one open by then.
    sendOperation(operation, notepadId = this.currentNotepadId) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN && !this.isReceivingUpdate) {
            if (this.DEBUG) {
                console.log('Sending operation:', operation);
            }
            
            this.ws.send(JSON.stringify({
                type: 'operation',
                operation,
                notepadId,
                userId: this.userId
            }));

            // Set up retry if no acknowledgment received
            const retryTimeout = setTimeout(() => {
                if (this.operationsManager.pendingOperations.has(operation.id)) {
                    if (this.DEBUG) {
                        console.log('Operation not acknowledged, retrying:', operation.id);
                    }
                    this.sendOperation(operation, notepadId);
                }
            }, 3000); // Retry after 3 seconds

            // Store retry timeout with the operation
            operation.retryTimeout = retryTimeout;
        }
    }

    // Update local cursor position
    updateLocalCursor() {
        clearTimeout(this.cursorUpdateTimeout);
        this.cursorUpdateTimeout = setTimeout(() => {
            const now = Date.now();
            if (now - this.lastCursorUpdate < this.CURSOR_UPDATE_INTERVAL || !this.currentNotepadId) return;
            
            this.lastCursorUpdate = now;
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                const position = this.editor.selectionStart;
                if (this.DEBUG) {
                    console.log('Sending cursor update, position:', position);
                }
                this.ws.send(JSON.stringify({
                    type: 'cursor',
                    userId: this.userId,
                    color: this.userColor,
                    position: position,
                    notepadId: this.currentNotepadId
                }));
            }
        }, 50); // 50ms debounce
    }

    // Clean up resources
    cleanup() {
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        clearTimeout(this.cursorUpdateTimeout);
    }

    // Tell the other pages something, if the line is open.
    tell(message) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
    }

    // Tell remote users that a pad they deleted was kept here.
    tellDeleteReverted(notepadId, notepadName) {
        this.messageQueue.push({ type: 'notify_delete_revert', notepadId, notepadName, userId: this.userId });
        // Queued while the socket is down: this.ws.onopen sends it
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.debounceSendQueue();
    }

    toastRemoteConnection(isConnect, data) {
        const appSettings = this.settingsManager.getSettings();
        if (appSettings.enableRemoteConnectionMessages) { 
            let message = isConnect ? 'Remote User Connected' : 'Remote User Disconnected';
            if (data.count > 1) message += ` - (${data.count} Online)`;
            this.toaster.show(message);
        }
    }

    debounceSendQueue() {        
        clearTimeout(this.messageQueueTimer);
        this.messageQueueTimer = setTimeout(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                while (this.messageQueue.length > 0) {
                    const message = this.messageQueue.shift();
                    try {
                        this.ws.send(JSON.stringify(message));
                    } catch(error) {
                        console.error("error sending queued message", error);
                    }
                }
            } else {
                console.error('WebSocket connection is not open.');
            }
        }, this.debounceDelay);
    }

    getWSCount() {
        return this.wsCount;
    }
} 