// Jupyter notebook (nbformat 4) types, plus the shape cells are shown in
export type NotebookCellType = 'code' | 'markdown' | 'raw'
type NotebookText = string | string[]

export type NotebookCellOutput =
  | { output_type: 'stream'; name?: string; text: NotebookText }
  | {
      output_type: 'execute_result' | 'display_data'
      data?: Record<string, unknown>
      metadata?: Record<string, unknown>
      execution_count?: number | null
    }
  | {
      output_type: 'error'
      ename: string
      evalue: string
      traceback: string[]
    }

export type NotebookCell = {
  cell_type: NotebookCellType
  id?: string
  source: NotebookText
  metadata: Record<string, unknown>
  execution_count?: number | null
  outputs?: NotebookCellOutput[]
}
export type NotebookContent = {
  cells: NotebookCell[]
  metadata: { language_info?: { name: string }; [key: string]: unknown }
  nbformat: number
  nbformat_minor: number
}

export type NotebookOutputImage = {
  image_data: string
  media_type: 'image/png' | 'image/jpeg'
}
export type NotebookCellSourceOutput = {
  output_type: NotebookCellOutput['output_type']
  text?: string
  image?: NotebookOutputImage
}
export type NotebookCellSource = {
  cellType: NotebookCellType
  source: string
  execution_count?: number
  cell_id: string
  language?: string
  outputs?: NotebookCellSourceOutput[]
}
