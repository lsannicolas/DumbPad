// Operation Types
export const OperationType = {
    INSERT: 'insert',
    DELETE: 'delete'
};

// A short mark of a whole text, to tell whether two pages hold the same one (cyrb53, a 53-bit hash).
export function textMark(text) {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        a = Math.imul(a ^ c, 2654435761);
        b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return `${text.length}:${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

export class OperationsManager {
    constructor() {
        this.DEBUG = false;
        this.nextOperationId = 0;
    }

    // Create an operation object with unique ID
    createOperation(type, position, text = '', userId) {
        const operation = { id: this.nextOperationId++, type, position, text, userId, timestamp: Date.now() };
        if (this.DEBUG) console.log('Created operation:', operation);
        return operation;
    }

    // The operations that turn one text into another: what went is deleted, what came is inserted.
    operationsBetween(before, after, userId) {
        let start = 0, end = 0;
        const most = Math.min(before.length, after.length);
        while (start < most && before[start] === after[start]) start++;
        while (end < most - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
        const gone = before.slice(start, before.length - end), come = after.slice(start, after.length - end);
        return [[OperationType.DELETE, gone], [OperationType.INSERT, come]].filter(([, text]) => text)
            .map(([type, text]) => this.createOperation(type, start, text, userId));
    }

    // Apply an operation to the text
    applyOperation(operation, text) {
        let result;
        switch (operation.type) {
            case OperationType.INSERT:
                result = text.slice(0, operation.position) + operation.text + text.slice(operation.position);
                break;
            case OperationType.DELETE:
                result = text.slice(0, operation.position) + text.slice(operation.position + operation.text.length);
                break;
            default:
                result = text;
        }
        
        if (this.DEBUG) {
            console.log('Applied operation:', operation, 'Result:', result);
        }
        
        return result;
    }
}
