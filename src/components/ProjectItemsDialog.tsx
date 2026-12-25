import React from 'react';
import { Box, Text } from '../ink.js';
import { approveProjectItems, declineProjectItems, describeProjectItem, type ProjectItem } from '../utils/projectApprovals.js';
import { revealHiddenCharacters } from '../utils/revealHiddenCharacters.js';
import { Select } from './CustomSelect/index.js';
import { Dialog } from './design-system/Dialog.js';

const KIND_LABEL: Record<ProjectItem['kind'], string> = {
  mcp: 'MCP server',
  agent: 'Agent',
  skill: 'Skill',
  schedule: 'Scheduled prompt',
  plugin: 'Plugin (can run commands)',
  marketplace: 'Plugin marketplace'
};

type Props = {
  items: ProjectItem[];
  onDone(): void;
};

/** Asks before hooks, servers and scheduled prompts shipped in the repo can run. */
export function ProjectItemsDialog({ items, onDone }: Props) {
  const choose = (value: 'yes' | 'no') => {
    if (value === 'yes') approveProjectItems(items);
    else declineProjectItems(items);
    onDone();
  };
  return <Dialog title="This project can run things on its own" color="warning" onCancel={() => choose('no')}>
      <Text>These come from files in the project and would run without asking each time:</Text>
      <Box flexDirection="column">
        {items.map((item, i) => <Box key={i} flexDirection="column">
            <Text bold={true}>{KIND_LABEL[item.kind]}: {revealHiddenCharacters(item.name)}</Text>
            {describeProjectItem(item).map((line, j) => <Text key={j}>{'  '}{line}</Text>)}
          </Box>)}
      </Box>
      <Select options={[{
      label: "No, don't run these",
      value: 'no'
    }, {
      label: 'Yes, I checked them',
      value: 'yes'
    }]} onChange={value => choose(value as 'yes' | 'no')} onCancel={() => choose('no')} />
    </Dialog>;
}
