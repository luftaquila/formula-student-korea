import { createRenderer } from "vue";

export function createTestRenderer() {
  return createRenderer({
    patchProp() {},
    insert(child, parent) {
      parent.children ||= [];
      parent.children.push(child);
      child.parent = parent;
    },
    remove(child) {
      const index = child.parent?.children?.indexOf(child) ?? -1;
      if (index >= 0) child.parent.children.splice(index, 1);
    },
    createElement(type) { return { type, children: [], parent: null }; },
    createText(text) { return { text, parent: null }; },
    createComment(text) { return { comment: text, parent: null }; },
    setText(node, text) { node.text = text; },
    setElementText(node, text) { node.text = text; },
    parentNode(node) { return node.parent; },
    nextSibling() { return null; },
  });
}
