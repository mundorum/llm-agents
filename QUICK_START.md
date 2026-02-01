# Quick Start Guide - Enhanced Pub/Sub System

## New Features Overview

### 1. Dynamic Data Sources
- **Replace** single Schema field with flexible data sources
- **Add multiple** data sources using "Add Data Source" button
- Each data source has:
  - **Label**: Reference name (e.g., "Schema", "Context", "Rules")
  - **Content**: Manual text input
  - **File Upload**: Optional .txt or .csv file upload
- Use data source in prompts: `{Label}` (e.g., `{Schema}`, `{Context}`)

### 2. Show Result Checkbox
- **No more FINAL topic** required
- Each agent has a "Show result" checkbox
- **Multiple agents** can show results
- Results are **concatenated** in Final Result box with agent names as separators

### 3. Optional Publish Topic
- Publish Topic field is now **optional**
- Leave empty if agent shouldn't publish to bus
- Useful for final agents that only display results

## How to Use

### Step 1: Set Up Data Sources

Click "Add Data Source" to create data sources:

**Example 1: Database Schema**
- Label: `Schema`
- Content: 
```
Tables:
- users (id, name, email)
- orders (id, user_id, total)
```

**Example 2: Business Rules**
- Label: `Rules`
- Content or Upload File: company_policies.txt

**Example 3: Sample Data**
- Label: `SampleData`
- Upload: sales_data.csv

### Step 2: Enter User Question

In the "User Question" box:
```
What are the top 10 customers by total order value?
```

### Step 3: Configure Agents

**Agent 1: Query Generator**
- Title: `SQL Generator`
- Prompt:
```
User wants to know: {question}

Database schema:
{Schema}

Generate a SQL query to answer this question.
```
- Model: `phi3`
- Subscribe: `START`
- Publish: `SQL_QUERY` *(optional - leave empty if not needed)*
- ☑ Show result

**Agent 2: Query Explainer** *(if you published from Agent 1)*
- Title: `Explainer`
- Prompt:
```
Explain this SQL query in simple terms:
{input}

Original question: {question}
```
- Model: `phi3`
- Subscribe: `SQL_QUERY`
- Publish: *(leave empty)*
- ☑ Show result

### Step 4: Execute

Click "Execute Pipeline" and see both results in the Final Result box:

```
--- SQL Generator ---

SELECT u.name, SUM(o.total) as total_value
FROM users u
JOIN orders o ON u.id = o.user_id
GROUP BY u.id, u.name
ORDER BY total_value DESC
LIMIT 10

--- Explainer ---

This query finds the top 10 customers by combining user and order data...
```

## Data Source Examples

### Medical Analysis with Multiple Sources

**Data Source 1:**
- Label: `Symptoms`
- Content: Upload patient_symptoms.txt

**Data Source 2:**
- Label: `Guidelines`
- Content: Upload medical_guidelines.pdf (as text)

**Data Source 3:**
- Label: `History`  
- Content:
```
Patient: 45 year old male
Previous conditions: Hypertension, Diabetes Type 2
Current medications: Metformin, Lisinopril
```

**Agent Prompt:**
```
Patient history:
{History}

Current symptoms:
{Symptoms}

Clinical guidelines:
{Guidelines}

Based on all available information, provide preliminary assessment.
```

### Multi-Document Analysis

**Data Source 1: Report1**
- Upload: quarterly_report_q1.txt

**Data Source 2: Report2**
- Upload: quarterly_report_q2.txt

**Data Source 3: Report3**
- Upload: quarterly_report_q3.txt

**Agent Prompt:**
```
Compare these three quarterly reports:

Q1: {Report1}
Q2: {Report2}  
Q3: {Report3}

Identify trends and key changes across quarters.
```

## Using File Uploads

### Text Files (.txt)
- Uploaded content is appended to existing content
- Separator added automatically: `--- Uploaded File ---`

### CSV Files (.csv)
- Uploaded as plain text
- Agents can parse and process the CSV content

### Combining Manual + File Content
1. Type some context in the Content box
2. Upload a file
3. Both are concatenated together

Example:
```
Manual content: "This is sales data for 2024"

--- Uploaded File ---

Product,Sales,Region
Widget,1000,North
Gadget,1500,South
...
```

## Agent Configuration Patterns

### Pattern 1: Analysis Only (No Publishing)
```
Agent: Data Analyzer
Subscribe: START
Publish: (empty)
☑ Show result
```
Perfect for final analysis agents.

### Pattern 2: Pipeline with Multiple Displays
```
Agent 1: Extractor
Subscribe: START
Publish: EXTRACTED
☑ Show result ← See extracted data

Agent 2: Processor  
Subscribe: EXTRACTED
Publish: PROCESSED
☑ Show result ← See processed data

Agent 3: Summarizer
Subscribe: PROCESSED
Publish: (empty)
☑ Show result ← See final summary
```
All three results appear in Final Result box!

### Pattern 3: Conditional Display
```
Agent 1: Classifier
Subscribe: START
Publish: CLASSIFIED
☐ Don't show (internal step)

Agent 2: Handler
Subscribe: CLASSIFIED  
Publish: (empty)
☑ Show result ← Only show final result
```

## Prompt Placeholder Reference

| Placeholder | Contains | When to Use |
|------------|----------|-------------|
| `{question}` | User's input question | First agent, or any agent needing original question |
| `{input}` | Message from subscribed topic | Middle/end agents in chain |
| `{YourLabel}` | Content from data source | Any agent needing that data |

### Example Using All Placeholders:
```
User asked: {question}

Previous analysis: {input}

Reference data:
{Schema}
{Rules}
{Context}

Generate final response considering all information above.
```

## Tips and Best Practices

### Data Source Organization
1. **Use clear labels**: "Schema" not "s", "Context" not "c1"
2. **One concern per source**: Separate schema, rules, examples
3. **Reusable sources**: Multiple agents can reference same data source

### Show Result Strategy
1. **Debug mode**: Check all agents to see intermediate results
2. **Production mode**: Only check final agent(s)
3. **Comparison**: Check multiple agents to compare approaches

### Optional Publishing
- **Last agent**: Usually doesn't need to publish
- **Dead-end branches**: Agents that don't trigger others
- **Display-only**: Agents that just show results

### File Upload Tips
1. Keep files relatively small (< 1MB recommended)
2. Use .txt for unstructured text
3. Use .csv for tabular data
4. Files are read as plain text (not executed)

## Common Workflows

### Workflow 1: SQL Generation from Question + Schema

**Data Sources:**
- Schema: `{Schema}`

**User Question:** "Find top customers"

**Agents:**
1. Analyzer → Publish: ANALYZED
2. SQL Generator (uses {Schema}, {input}) → Show ☑

### Workflow 2: Medical Diagnosis with Multiple Data

**Data Sources:**
- Symptoms: Upload patient file
- History: Manual text
- Guidelines: Upload reference

**User Question:** "Preliminary assessment?"

**Agents:**
1. Symptom Extractor (uses {Symptoms}) → Publish: EXTRACTED
2. Analyzer (uses {input}, {History}, {Guidelines}) → Show ☑

### Workflow 3: Multi-Document Synthesis

**Data Sources:**
- Doc1, Doc2, Doc3: Upload files

**Agents:**
1. Extractor (uses {Doc1}, {Doc2}, {Doc3}) → Publish: EXTRACTED, Show ☑
2. Synthesizer (uses {input}) → Show ☑

Both extraction and synthesis appear in Final Result!

## Troubleshooting

**Q: Data source not replaced in prompt**
- Check label matches exactly (case-sensitive)
- Use curly braces: `{Label}` not `Label`

**Q: Multiple results not showing**
- Ensure "Show result" is checked for each agent
- Results appear in order of execution

**Q: Agent not receiving data**
- Check Subscribe Topic matches previous Publish Topic
- Remember: Publish Topic is optional for last agents

**Q: File upload not working**
- Check file is .txt or .csv
- Content appends to existing text
- Large files may take time to load
